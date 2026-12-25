/* The looks the controls of the Activity page share. Each is at least 44 px both ways on a phone. */

export const RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const BUTTON = `inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 text-body font-semibold hover:bg-sunken max-sm:h-11 ${RING}`;
export const QUIET = `${BUTTON} text-secondary hover:text-primary`;
/** The same button where it does something to the page. */
export const ACTION = `${BUTTON} text-accent`;
