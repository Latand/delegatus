type RecoveryTick = () => Promise<void>;

/** Fallback interval for reconciling outstanding sends and explicit account changes. */
export const DELIVERY_RECOVERY_INTERVAL_MS = 60_000;

/** How long one coordinator pass waits for its conversations' lanes before it
    ends; a lane still running keeps its conversation and asks for the next
    pass when it ends (docs/design/delivery-progress-and-drain.md, B1). */
export const HELD_DRAIN_PASS_BUDGET_MS = 5_000;

/** How long one lane may keep the advancement permit before the next waiting
    conversation may start its own switch. */
export const ADVANCEMENT_LEASE_MS = HELD_DRAIN_PASS_BUDGET_MS;

interface ControllerSignalState {
  tick: RecoveryTick | null;
  scheduled: boolean;
}

/* Next route handlers and instrumentation can evaluate this module in
   separate bundle realms. Their shared process object carries the controller
   registration and coalescing state across those evaluations. */
const signalHost = process as typeof process & {
  __llvDeliveryRecoverySignal?: ControllerSignalState;
};

const signal = signalHost.__llvDeliveryRecoverySignal ??= { tick: null, scheduled: false };

export function registerDeliveryRecoveryTick(tick: RecoveryTick): () => void {
  signal.tick = tick;
  return () => {
    if (signal.tick === tick) signal.tick = null;
  };
}

/** The wait a lost wake records when nothing in its process recovers sends
    left assigned: the send cannot arrive by waiting, and its settlement
    deadline fences it so it may be sent again. */
export const DELIVERY_RECOVERY_ABSENT =
  "no delivery pass reached it when due, and no delivery recovery runs in this process; it is fenced at its settlement deadline and may then be sent again";

/** Asks for a delivery recovery pass. Answers whether this process has one to
    ask: a lost wake with nothing registered is never delivered by waiting. */
export function requestDeliveryRecoveryTick(): boolean {
  if (signal.tick === null) return false;
  if (signal.scheduled) return true;
  signal.scheduled = true;
  queueMicrotask(() => {
    signal.scheduled = false;
    const tick = signal.tick;
    if (tick === null) return;
    void tick().catch((error) => {
      console.error("[delivery recovery] requested reconciliation failed", error);
    });
  });
  return true;
}
