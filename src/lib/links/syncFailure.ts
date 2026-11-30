/**
 * How a board sync stops (docs/design/linked-installs.md M.13). A refused page
 * names the limit or field that failed; a busy store is waited for and then
 * said as busy; anything else carries a fixed cause. No name here holds a
 * message, a path or row text, so each one can cross the wire and enter a log.
 */
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { stateDatabaseBusy, stateLockDeferral, waitForStateLock } from "@/lib/state/lockWait";
import { PrivacyWorkError, privacyFailureOf } from "@/lib/memory/privacyFailure";

/** The most bytes one `boards/sync` request or answer may hold, on both sides. */
export const SYNC_BODY_BYTES = 1_048_576;
/** A refused page answers the body every release sends, `{"error":"malformed"}`;
    the limit or field it failed travels in this response header. */
export const SYNC_LIMIT_HEADER = "x-delegatus-limit";
/** How long one store write of a sync waits for another writer. */
export const LINK_STORE_WAIT_MS = 10_000;
let storeWaitMs = LINK_STORE_WAIT_MS;
/** A harness shortens the wait to reach the busy outcome quickly. */
export function setLinkStoreWaitForTests(ms: number | null): void { storeWaitMs = ms ?? LINK_STORE_WAIT_MS; }

const SAFE_DETAIL = /^[A-Za-z0-9_.:-]{1,64}$/;
/** A peer-supplied limit, field or cause name, or nothing when it is not one. */
export const syncDetail = (value: unknown): string | undefined => typeof value === "string" && SAFE_DETAIL.test(value) ? value : undefined;

/** One store step of a sync, waited for without blocking the process. Only a
    refusal raised before the write was admitted is retried, so the step runs
    at most once to completion. A step that finds the store free costs nothing
    beyond itself; `onWait` runs when it has to wait. */
export async function linkStoreStep<T>(site: string, operation: () => T, onWait?: () => void): Promise<T> {
  try { return operation(); }
  catch (error) { if (!stateLockDeferral(error)) throw error; }
  onWait?.();
  return waitForStateLock(`links.${site}`, operation, { waitMs: storeWaitMs });
}

export function linkStoreBusy(error: unknown): boolean {
  return error instanceof FileTransactionBusyError || (error instanceof Error && error.name === "FileTransactionBusyError")
    || stateDatabaseBusy(error) || privacyFailureOf(error) === "store-busy";
}

/** The fixed cause of a failure this machine hit while serving or preparing a
    sync: a page worker's category, a store category, or `internal`. */
export function syncCause(error: unknown): string {
  if (linkStoreBusy(error)) return "store-busy";
  const cause = privacyFailureOf(error);
  return cause === "worker-unavailable" && !(error instanceof PrivacyWorkError) ? "internal" : cause;
}
