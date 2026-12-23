import { ink } from "../prototype/parts";

/*
 * How a column with an opened card ends. The approved board stops the column at
 * the last whole line; an opened card is a stack of tall rows, so there that left
 * a hole under the card and half a row in it. Here the column keeps its full
 * height and what does not fit whole is held back until a scroll brings it in
 * (`[data-held]` in open-card.css).
 */

/** What is shown whole or held back as one: a conversation, a heading, a paragraph, a picture row, the card's action. */
const UNITS = [
  ".v1-top", ".br-summary > p", ".oc-columns", ".oc3-scale", "[data-oc-talk]", ".oc-rest", ".oc1-head", ".oc1-ahead", ".oc2-head", ".oc2-day", ".oc3-head", ".oc3-loose",
  ".v1-facts > dt", ".v1-facts > dd", ".br-links", ".br-fold", ".br-tokens", ".v1-flap tr",
  /* The closed card under it. */
  ".oc-closed-name", ".v1-long", ".v1-tall > li", ".v1-plain", ".oc-now", ".oc-over", ".br-attached",
].join(", ");

/** What says something only about the unit after it, so it never stands last. */
const HEADINGS = ".oc-columns, .oc3-scale, .oc1-head[aria-expanded=true], .oc2-day, .oc3-head[aria-expanded=true], .oc3-loose, .oc-closed-name, .v1-facts > dt";

/** The least space between the last line and the edge. */
const CLEAR = 6;

export function holdBack(column: HTMLElement, moving: boolean): boolean {
  for (const unit of column.querySelectorAll("[data-held]")) unit.removeAttribute("data-held");
  if (moving || !column.querySelector(".oc-work")) return false;
  if (column.scrollHeight - column.scrollTop <= column.clientHeight + 1) return true;
  const { top, bottom } = column.getBoundingClientRect();
  const units = [...column.querySelectorAll<HTMLElement>(UNITS)].filter((unit) => { const box = unit.getBoundingClientRect(); return box.height > 0 && box.bottom > top; });
  let after = false;
  /** The end of what a heading needs under it, or of the unit itself. */
  let end = 0;
  for (const unit of units.reverse()) {
    const cut = unit.getBoundingClientRect().bottom > bottom - CLEAR && ink(unit, null, ".oc-dot, .oc3-track > b").some((line) => line.bottom + CLEAR > bottom);
    if (!unit.matches(HEADINGS)) end = unit.getBoundingClientRect().bottom;
    after = cut || (after && unit.matches(HEADINGS));
    unit.toggleAttribute("data-held", after);
    /* A heading just pressed, or reached by the keyboard, comes in with what it opened. */
    if (after && unit.contains(document.activeElement)) {
      const from = column.scrollTop;
      column.scrollTop += end + CLEAR - bottom;
      /* The scroll settles the edge again; a snap that refuses it leaves this pass to finish. */
      if (column.scrollTop !== from) return true;
    }
  }
  return true;
}
