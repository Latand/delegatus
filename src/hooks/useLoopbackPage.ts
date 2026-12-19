import { useSyncExternalStore } from "react";

const LOOPBACK = /^(?:localhost\.?|.*\.localhost\.?|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i;
const noSubscription = () => () => {};

/** Whether this page was opened at an address of the browser's own computer. */
export const loopbackPage = (): boolean => LOOPBACK.test(window.location.hostname);

/**
 * `loopbackPage` for rendering. It only picks words and steps: a tunnel or a
 * proxy on this computer can make it wrong, so no permission depends on it.
 */
export function useLoopbackPage(): boolean {
  return useSyncExternalStore(noSubscription, loopbackPage, () => false);
}
