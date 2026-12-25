import type { PhoneOpenReport } from "@/lib/view/phoneOpen";

/**
 * The browser side of the phone-open record: once per page, the first card of
 * a phone's board reports whether its rows came from the board saved in this
 * browser and when it stood on the screen. Only an address that opens a board
 * counts: after a conversation or a task the time would be a visit, not an open.
 */
export const PHONE_OPEN_PATH = "/api/view/phone-open";
const LONGEST_MS = 600_000;

let saved = false;
let hidden = false;
let settled = true;

/** Reads the page as it opened. Runs with the module; tests open further pages. */
export function watchPhoneOpen(): void {
  if (typeof window === "undefined") return;
  saved = false;
  settled = window.location?.pathname !== "/" || !/^(?:#p=[^&]*)?$/.test(window.location.hash);
  hidden = document.visibilityState === "hidden";
}
watchPhoneOpen();
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") hidden = true; });
}

/** Where the rows on the screen came from; said with every commit of them. */
export function noteBoardRows(fromSavedBoard: boolean): void {
  saved = fromSavedBoard;
}

/** Called after every commit of the phone's board. The first one with a card
    is reported once its frame is up. */
export function notePhoneBoard(board: ParentNode | null): void {
  if (settled || !board?.querySelector("[data-phone-card-title]")) return;
  settled = true;
  requestAnimationFrame(() => {
    const report: PhoneOpenReport = { schemaVersion: 1, saved, ms: Math.min(LONGEST_MS, Math.round(performance.now())), hidden };
    void fetch(PHONE_OPEN_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report), keepalive: true }).catch(() => {});
  });
}
