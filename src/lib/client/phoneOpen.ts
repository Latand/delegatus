import type { PhoneOpenReport } from "@/lib/view/phoneOpen";

/**
 * The browser side of the phone-open record: once per page, the first card of
 * a phone's board reports whether its rows came from the board saved in this
 * browser and when it stood on the screen. Only an address that opens a board
 * counts: after a conversation or a task the time would be a visit, not an open.
 */
export const PHONE_OPEN_PATH = "/api/view/phone-open";
const LONGEST_MS = 600_000;

let hidden = false;
let settled = true;
/** The board whose next frame is looked at; null while none is awaited. */
let awaited: { board: Element } | null = null;

/** Reads the page as it opened. Runs with the module; tests open further pages. */
export function watchPhoneOpen(): void {
  if (typeof window === "undefined") return;
  settled = window.location?.pathname !== "/" || !/^(?:#p=[^&]*)?$/.test(window.location.hash);
  hidden = document.visibilityState === "hidden";
  awaited = null;
}
watchPhoneOpen();
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") hidden = true; });
}

/** The first card a person can see: in the open column, with a part of its
    title inside both the column and the screen. The pager keeps every column
    mounted beside the open one, and behind the timeline. */
function visibleCard(board: Element): Element | null {
  const column = board.isConnected ? board.querySelector("[data-tracks] [data-board]") ?? board.querySelector(`[data-phone-kanban-column="${board.getAttribute("data-phone-kanban-active")}"]`) : null;
  if (!column) return null;
  const frame = column.getBoundingClientRect();
  const top = Math.max(0, frame.top);
  const left = Math.max(0, frame.left);
  const bottom = Math.min(window.innerHeight, frame.bottom);
  const right = Math.min(window.innerWidth, frame.right);
  for (const title of column.querySelectorAll("[data-phone-card-title]")) {
    const box = title.getBoundingClientRect();
    if (box.width > 0 && box.height > 0 && box.top < bottom && box.bottom > top && box.left < right && box.right > left) return title;
  }
  return null;
}

/** Called after every commit of the phone's board. The first frame that shows
    a card is reported, with the source of the rows that card stands among. */
export function notePhoneBoard(board: Element | null): void {
  if (settled || !board?.querySelector("[data-phone-card-title]")) return;
  if (awaited) {
    awaited.board = board;
    return;
  }
  const mine = awaited = { board };
  requestAnimationFrame(() => {
    if (awaited !== mine) return;
    awaited = null;
    const shown = visibleCard(mine.board);
    if (!shown) return;
    settled = true;
    const report: PhoneOpenReport = {
      schemaVersion: 1, saved: shown.closest("[data-saved-board]") !== null,
      ms: Math.min(LONGEST_MS, Math.round(performance.now())), hidden,
    };
    void fetch(PHONE_OPEN_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report), keepalive: true }).catch(() => {});
  });
}
