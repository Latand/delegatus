import type { Rect } from "@/lib/voiceCompanion/placement";
import { createPageVisibilityGuard } from "./pageVisibility";

/**
 * What the desktop shell tells the voice companion about its own surfaces
 * (#2519, design note §9 "Stated behaviour"). The product mount and the
 * evidence fixture pass the same six values, so the placement the driver
 * measures is the one the product computes.
 */

/** Surfaces the shell treats as controls beyond what a selector of buttons finds:
    a board card drags as a whole, and the feed's way-back strip is one control. */
export const COMPANION_PROTECT = ".kb .card,[data-feed-jump-strip]";
/** What the shell draws on the toast layer, above the companion's dock layer: the companion stands clear of each. */
export const COMPANION_OVER = "[data-attention-toast],[data-sound-caption],[data-task-toasts] > *,[data-telemetry-notice]";
/** What says which page this is and leads around it: the bar with the title, its count and search, the tabs, a
    column's head, the project rail. A companion opened on request over the page's work keeps off these while any
    other place is left. */
export const COMPANION_HEAD = ".kb > .bar,.kb .tabs-nav,.kb .col-head,[data-project-rail]";
/** Where the companion never stands, by default or by hand, gaps between the controls included: every header, the
    lines under Legatus's head, the composer, and the column of forms and decisions. */
export const COMPANION_KEEP_OFF = "header,.kb .tabs-nav,[data-legatus-lines],[data-composer-box],[data-decision-column]";
/** Surfaces that fill with rows carrying their own controls: a conversation's feed. */
export const COMPANION_ROWS = "[data-log-feed-scroller]";
/* While the reader is away from a feed's end, the feed shows a strip under itself with the way back. */
const FEED_STRIP_HEIGHT = 44;

/** Room kept for a feed's way-back strip before the strip exists. Once it is shown it is protected as
    the control it is, and the two readings give the same rectangle. */
export function companionReserved(): Rect[] {
  const canRead = createPageVisibilityGuard();
  return [...document.querySelectorAll<HTMLElement>(COMPANION_ROWS)].flatMap((feed) => {
    if (!canRead(feed) || feed.checkVisibility?.({ contentVisibilityAuto: true }) === false) return [];
    const box = feed.getBoundingClientRect();
    const shown = [...document.querySelectorAll<HTMLElement>("[data-feed-jump-strip]")].some((strip) => canRead(strip) && strip.checkVisibility?.({ contentVisibilityAuto: true }) !== false && Math.abs(strip.getBoundingClientRect().top - box.bottom) < 2);
    return shown || box.height <= FEED_STRIP_HEIGHT ? [] : [{ x: box.x, y: box.bottom - FEED_STRIP_HEIGHT, width: box.width, height: FEED_STRIP_HEIGHT }];
  });
}

/** Whether the shell's late surface is on the page: the system readings at the foot of the sidebar show
    nothing until its first poll, 1.5 s after it mounts, and then takes its place. A folded block draws none. */
export function companionShellReady(): boolean {
  return document.querySelector("[data-system-readings], [data-system='folded'], [data-resources-footer]") !== null;
}

/** Sent on the window when the settings surface saved a change, so the mounted companion reads it at once. */
export const COMPANION_SETTINGS_EVENT = "delegatus:voice-companion-settings";
