import type { CSSProperties } from "react";

/*
 * The marks the Activity page draws with
 * (docs/design/activity-dashboard-v2.md, "Colour"). Two hues carry the page:
 * indigo is a person, teal is agents; tokens are grey. The hatch is a stretch
 * that was not read. The SVG pattern and the CSS stripes lean the same way.
 */

export type MarkKind = "you" | "supervised" | "tokens" | "unread";

export const MARK_FILL: Record<MarkKind, string> = {
  you: "var(--mark-you)",
  supervised: "var(--mark-supervised)",
  tokens: "var(--mark-kind-3)",
  unread: "url(#activity-hatch-unread)",
};

const STRIPE_UNREAD = "repeating-linear-gradient(45deg, var(--mark-hatch) 0 1.2px, transparent 1.2px 3.5px), var(--mark-track)";

export function markStyle(kind: MarkKind): CSSProperties {
  if (kind === "unread") return { background: STRIPE_UNREAD };
  return { background: MARK_FILL[kind] };
}

/** The hatch, defined once per page and referenced by every chart. */
export function MarkPatterns() {
  return (
    <svg width="0" height="0" className="absolute" aria-hidden focusable="false">
      <defs>
        <pattern id="activity-hatch-unread" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
          <rect width="4" height="4" fill="var(--mark-track)" />
          <line x1="0" y1="0" x2="0" y2="4" stroke="var(--mark-hatch)" strokeWidth="1.2" />
        </pattern>
      </defs>
    </svg>
  );
}
