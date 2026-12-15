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

export function requestDeliveryRecoveryTick(): void {
  if (signal.scheduled || signal.tick === null) return;
  signal.scheduled = true;
  queueMicrotask(() => {
    signal.scheduled = false;
    const tick = signal.tick;
    if (tick === null) return;
    void tick().catch((error) => {
      console.error("[delivery recovery] requested reconciliation failed", error);
    });
  });
}
