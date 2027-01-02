"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { PHONE_LINE_PX, phoneField } from "@/lib/composerScroll";

import { useMeasuredHeight } from "./useMeasuredHeight";

/** Mobile v2's one bar above the conversation (`chatBudget.BAR_PX`). */
const BAR_PX = 52;

/**
 * The phone's field: whether the operator writes, which of its two heights is
 * chosen, and what `phoneField` makes of that in the room there is.
 *
 * Writing starts with the field's focus and ends when the focus has left the
 * composer. The end waits for the press that took the focus to finish: the
 * composer shrinks then, and a press answered by a page that moved under the
 * finger would land on something else.
 */
export function usePhoneField({ active, column, rows, visibleHeight, surfaces, dictating, call }: {
  active: boolean;
  /** The conversation this composer is in, as measured; 0 when it is in none. */
  column: number;
  rows: number;
  visibleHeight: number;
  surfaces: number;
  /** A dictation runs: its words need the room typed ones do. */
  dictating: boolean;
  /** A voice call runs. */
  call: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const [tall, setTall] = useState(false);
  const [pull, setPull] = useState(0);
  const [waiting, setWaiting] = useState<HTMLElement | null>(null);
  const [extra, setExtra] = useState<HTMLElement | null>(null);
  const [over, setOver] = useState<HTMLElement | null>(null);
  const waitingHeight = useMeasuredHeight(active ? waiting : null);
  const extraHeight = useMeasuredHeight(active ? extra : null);
  const overHeight = useMeasuredHeight(active ? over : null);
  const [need, setNeed] = useState(0);
  const typing = active && (focused || dictating);

  const pressed = useRef(false);
  const leaving = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settle = useCallback(() => {
    if (leaving.current === null) return;
    clearTimeout(leaving.current);
    leaving.current = setTimeout(() => { leaving.current = null; setFocused(false); }, 0);
  }, []);
  useEffect(() => {
    if (!active || !focused) return;
    const down = () => { pressed.current = true; };
    const up = () => { pressed.current = false; settle(); };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      pressed.current = false;
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [active, focused, settle]);
  useEffect(() => () => { if (leaving.current !== null) clearTimeout(leaving.current); }, []);
  const enter = useCallback(() => {
    if (leaving.current !== null) { clearTimeout(leaving.current); leaving.current = null; }
    setFocused(true);
  }, []);
  const leave = useCallback(() => {
    if (leaving.current !== null) clearTimeout(leaving.current);
    /* A press that never says it ended still ends the writing. */
    leaving.current = setTimeout(() => { leaving.current = null; setFocused(false); }, pressed.current ? 700 : 0);
  }, []);

  /* A field that stands in no conversation (a draft, a task's form) has no
     feed to share the screen with: it grows with its text and has no grip. */
  const alone = column === 0;
  const height = alone ? Math.max(0, visibleHeight - BAR_PX) : column;
  const measured = phoneField({
    column: height,
    rows, typing, tall: tall || alone, pull, call, over: overHeight > 0, waiting: waitingHeight, extra: extraHeight, surfaces, need,
  });
  const room = alone ? { ...measured, grip: false, fixed: false } : measured;
  const toggle = useCallback(() => setTall((value) => !value), []);
  /** The finger let go: past half a line the field stays at the height it was pulled to. */
  const release = useCallback(() => {
    setPull((by) => { if (Math.abs(by) > PHONE_LINE_PX) setTall(by > 0); return 0; });
  }, []);
  return { ...room, typing, tall, call, column: height, enter, leave, toggle, pull: setPull, release, measureWaiting: setWaiting, measureExtra: setExtra, measureOver: setOver, measureNeed: setNeed };
}

export type PhoneFieldState = ReturnType<typeof usePhoneField>;
