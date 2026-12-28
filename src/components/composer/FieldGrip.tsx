"use client";

import { useRef } from "react";

import type { PhoneFieldState } from "@/hooks/usePhoneField";
import { useLocale } from "@/lib/i18n";

/** Further than this a press is a pull. */
const PULL_SLOP_PX = 5;

/** The phone field's grip: a tap changes between its two heights, a pull takes
    the field with the finger and leaves it at the nearer one. */
export function FieldGrip({ field }: { field: PhoneFieldState }) {
  const { t } = useLocale();
  const held = useRef<{ y: number; pulled: boolean } | null>(null);
  /* The click a press ends in was answered by the press. */
  const answered = useRef(false);
  const end = (lifted: boolean) => {
    const press = held.current;
    held.current = null;
    if (!press) return;
    answered.current = true;
    setTimeout(() => { answered.current = false; }, 400);
    if (press.pulled) field.release();
    else if (lifted) field.toggle();
  };
  return (
    <button
      type="button"
      className="fld-grip"
      data-field-grip=""
      aria-label={t(field.tall ? "composer.grip.smaller" : "composer.grip.taller")}
      aria-expanded={field.tall}
      onPointerDown={(event) => {
        event.preventDefault();
        held.current = { y: event.clientY, pulled: false };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onMouseDown={(event) => event.preventDefault()}
      onPointerMove={(event) => {
        if (!held.current) return;
        const by = held.current.y - event.clientY;
        if (Math.abs(by) > PULL_SLOP_PX) held.current.pulled = true;
        if (held.current.pulled) field.pull(by);
      }}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onClick={() => { if (!answered.current) field.toggle(); }}
    ><i aria-hidden /></button>
  );
}
