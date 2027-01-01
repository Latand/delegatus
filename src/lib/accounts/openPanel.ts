/**
 * Cross-surface request to open the existing Accounts panel focused on one
 * account (issue #229). A header account badge dispatches it; the sidebar's
 * account lines of that engine answer by opening the panel scrolled to that
 * account. No new menu is introduced — this only steers the existing surface.
 *
 * Desktop: the account lines are mounted unless the sidebar is hidden or its
 * system block is folded; a request brings both back. Mobile: the panel mounts
 * with the accounts screen. So the most recent request is also retained briefly
 * and claimed by a late-mounting listener on mount.
 */

export type AccountPanelEngine = "claude" | "codex" | "copilot" | "antigravity";

export interface AccountPanelRequest {
  engine: AccountPanelEngine;
  accountId: string;
}

const EVENT = "llv:open-accounts";
/** How long a request stays claimable by a late-mounting listener. */
const PENDING_TTL_MS = 5_000;

let pending: (AccountPanelRequest & { at: number }) | null = null;

/** Ask `engine`'s accounts surface to open, focused on `accountId`. */
export function requestAccountPanel(engine: AccountPanelEngine, accountId: string): void {
  pending = { engine, accountId, at: Date.now() };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<AccountPanelRequest>(EVENT, { detail: { engine, accountId } }));
  }
}

/** Whether a request is still waiting for a block to answer it. */
export function accountPanelRequestWaiting(): boolean {
  return pending !== null && Date.now() - pending.at <= PENDING_TTL_MS;
}

/** Claim a request, on hearing it or just after this engine's block mounted. Returns and clears it only while fresh and engine-matched. */
export function consumePendingAccountPanel(engine: AccountPanelEngine): AccountPanelRequest | null {
  if (!pending || pending.engine !== engine) return null;
  if (Date.now() - pending.at > PENDING_TTL_MS) {
    pending = null;
    return null;
  }
  const { accountId } = pending;
  pending = null;
  return { engine, accountId };
}

/** Subscribe to open requests. Returns an unsubscribe function. */
export function onAccountPanelRequest(handler: (request: AccountPanelRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<AccountPanelRequest>).detail;
    if (detail) handler(detail);
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
