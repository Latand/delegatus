import { AsyncLocalStorage } from "node:async_hooks";
import { captureProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";

/** The launch owner retains native evidence before protocol setup can await.
 * Nested adapters (including socket launches and namespace fallbacks) inherit
 * the same custody; they cannot silently create an unrecorded replacement. */
interface SetupCustody {
  enabled?(): boolean;
  beforeExec(): void;
  /** Asynchronous launch boundaries may wait for a writer. Final exec
   * fences still run synchronously before granting a native permit. */
  beforeExecOffLoop?(): Promise<void>;
  record(process: ProcessIdentity): void;
  /** A native proxy that has not received permission to start the engine. */
  recordWaiterOffLoop?(process: ProcessIdentity): Promise<void>;
  startWithheld?(waiter: ProcessIdentity): void;
  /** Roots reaped after the guarded fallback withheld its native exec acknowledgement. */
  execAckWithheld?(roots: readonly ProcessIdentity[]): void;
  /** Roots whose whole tree the adapter stopped and verified gone. */
  cleanupCovered?(roots: readonly ProcessIdentity[]): void;
  /** Last moment the process trees of a started engine can still be read. */
  beforeStartupStop?(): void;
  /** An adapter that already awaits readiness retains the same process while
   * a writer is busy; synchronous exec fences still use record(). */
  recordOffLoop?(process: ProcessIdentity, unit?: string | null): Promise<void>;
}
const custody = new AsyncLocalStorage<SetupCustody>();
export const structuredSetupWaiter = Symbol("structuredSetupWaiter");
function activeCustody(): SetupCustody | undefined {
  const current = custody.getStore();
  return current?.enabled?.() === false ? undefined : current;
}

export function withStructuredSetupCustody<T>(ports: SetupCustody | null, work: () => T): T {
  return ports ? custody.run(ports, work) : work();
}

export function beforeStructuredSetupExec(): void { activeCustody()?.beforeExec(); }

export async function beforeStructuredSetupExecOffLoop(): Promise<void> {
  const current = activeCustody();
  if (current?.beforeExecOffLoop) await current.beforeExecOffLoop();
  else current?.beforeExec();
}

export function structuredSetupCustodyActive(): boolean { return activeCustody() !== undefined; }

export function recordStructuredSetupStartWithheld(waiter: ProcessIdentity): void {
  activeCustody()?.startWithheld?.(waiter);
}

export function recordStructuredSetupExecAckWithheld(roots: readonly ProcessIdentity[]): void {
  activeCustody()?.execAckWithheld?.(roots);
}

/** Positive proof only: the adapter snapshotted each root while it was alive
 * (or ended its whole signal domain) and then verified every captured process
 * dead. A root that was merely found dead is never reported here. */
export function recordStructuredSetupCleanupCovered(roots: readonly ProcessIdentity[]): void {
  if (roots.length) activeCustody()?.cleanupCovered?.(roots);
}

/** A host whose startup failed is about to stop an engine that already ran.
 * Once its root exits, nothing can name the descendants it leaves behind. */
export function captureStructuredSetupBeforeStop(): void { activeCustody()?.beforeStartupStop?.(); }

export function retainStructuredSetupProcess(pid: number | undefined): void {
  if (pid && pid > 1) activeCustody()?.record(captureProcessIdentity(pid));
}

export async function retainStructuredSetupProcessOffLoop(pid: number | undefined, unit?: string | null): Promise<void> {
  const current = activeCustody();
  if (!current || !pid || pid <= 1) return;
  const identity = captureProcessIdentity(pid);
  if (current.recordOffLoop) await current.recordOffLoop(identity, unit);
  else current.record(identity);
}

export async function retainStructuredSetupWaiterOffLoop(pid: number | undefined): Promise<void> {
  const current = activeCustody();
  if (!current || !pid || pid <= 1) return;
  const identity = captureProcessIdentity(pid);
  if (current.recordWaiterOffLoop) await current.recordWaiterOffLoop(identity);
  else if (current.recordOffLoop) await current.recordOffLoop(identity);
  else current.record(identity);
}
