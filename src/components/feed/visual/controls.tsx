import type { ButtonHTMLAttributes } from "react";

/*
 * The text controls a visual component carries (a legend entry, the table and
 * text switches, "expand", "draw"): the feed's own hit height, 28 px for a
 * mouse and 44 px for a finger (`--tl-hit`). Their look is in
 * `timeline.css`, under the feed's root: the board resets every button in it.
 */
export const VISUAL_CONTROL = "tl-fig-key";

/** A control that acts on the whole component: a framed label inside the whole target. */
export function VisualButton({ children, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className">) {
  return <button type="button" {...props} className="tl-fig-button"><span>{children}</span></button>;
}
