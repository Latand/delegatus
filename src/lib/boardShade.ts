"use client";

import { useSyncExternalStore } from "react";

/*
 * The shade behind the board: the Delegatus mascot as a warm blur at the back
 * of the dark board (`src/styles/boardShade.css`). Two things live here, and
 * neither touches React once the layer is mounted:
 *
 *  - the switch in Settings → Appearance, kept on this device alone, like the
 *    sound and the role frame;
 *  - the glance: now and then the shade leans a little toward the mouse, holds
 *    it and comes back. One style write starts each lean and the browser's
 *    compositor plays it, so nothing runs per frame.
 */

export const BOARD_SHADE_KEY = "llv:board-shade:v1";

const listeners = new Set<() => void>();
/** The choice for this session, when the browser refused to store it. */
let unstored: boolean | null = null;

function read(): boolean {
  if (unstored !== null) return unstored;
  try { return window.localStorage.getItem(BOARD_SHADE_KEY) !== "off"; } catch { return true; }
}

export function setBoardShade(on: boolean): void {
  unstored = null;
  try { window.localStorage.setItem(BOARD_SHADE_KEY, on ? "on" : "off"); } catch { unstored = on; }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  /* Another tab on this device is the same device. */
  window.addEventListener("storage", listener);
  return () => { listeners.delete(listener); window.removeEventListener("storage", listener); };
}

/** On unless this device turned it off. The server draws none: the layer joins after hydration. */
export function useBoardShade(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}

/** The mouse moved: how long it may travel before the shade looks where it got to. */
export const GLANCE_NOTICE_MS = 600;
/** How long the lean is held, its travel (`--board-shade-turn`) included. */
export const GLANCE_HOLD_MS = 4_200;
/** The rest before the mouse is noticed again, its travel back included; up to twice this. */
export const GLANCE_REST_MS = 5_000;

const LEAN_X = 26;
const LEAN_Y = 14;
const TURN_DEG = 4;

/** Toward the pointer from the middle of the window: pixels and degrees, whole at its edges. */
export function glanceTransform(x: number, y: number, width: number, height: number): string {
  const side = (at: number, size: number) => Math.max(-1, Math.min(1, size > 0 ? (at / size) * 2 - 1 : 0));
  const dx = side(x, width), dy = side(y, height);
  return `translate3d(${(dx * LEAN_X).toFixed(1)}px, ${(dy * LEAN_Y).toFixed(1)}px, 0) rotate(${(dx * TURN_DEG).toFixed(2)}deg)`;
}

/**
 * Lets `layer` glance at the mouse until the returned stop is called. The
 * window's `pointermove` is listened to only while a glance may start, so
 * between glances a moving mouse costs nothing. Reduced motion, the light theme
 * and a hidden tab hold it still.
 */
export function startGlances(layer: HTMLElement, random: () => number = Math.random): () => void {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  let timer: ReturnType<typeof setTimeout> | null = null;
  let seen: { x: number; y: number } | null = null;

  const wait = (ms: number, then: () => void) => { timer = setTimeout(then, ms); };
  const notice = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    if (!seen) wait(GLANCE_NOTICE_MS, look);
    seen = { x: event.clientX, y: event.clientY };
  };
  const deaf = () => window.removeEventListener("pointermove", notice);
  const listen = () => { seen = null; window.addEventListener("pointermove", notice, { passive: true }); };
  const look = () => {
    deaf();
    layer.style.transform = glanceTransform(seen!.x, seen!.y, window.innerWidth, window.innerHeight);
    wait(GLANCE_HOLD_MS, back);
  };
  const back = () => {
    layer.style.transform = "";
    wait(GLANCE_REST_MS * (1 + random()), listen);
  };
  const still = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    deaf();
    layer.style.transform = "";
  };
  const settle = () => {
    still();
    const theme = document.documentElement.dataset.theme;
    if (!document.hidden && !reduced.matches && (theme ? theme === "dark" : dark.matches)) listen();
  };

  settle();
  document.addEventListener("visibilitychange", settle);
  reduced.addEventListener("change", settle);
  dark.addEventListener("change", settle);
  return () => {
    still();
    document.removeEventListener("visibilitychange", settle);
    reduced.removeEventListener("change", settle);
    dark.removeEventListener("change", settle);
  };
}
