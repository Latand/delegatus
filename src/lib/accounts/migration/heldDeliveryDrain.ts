/**
 * The held-delivery drain a Viewer runs while automatic account migration is
 * switched off (`LLV_ACCOUNT_CONTROLLER_DISABLED=1`).
 *
 * A send that is accepted but not claimed by its own request (a host being
 * recovered, an earlier admission on the same conversation still assigned, a
 * writer lock past its deadline) stays `assigned` in the registry, and only a
 * coordinator pass claims it later. Every later send to that conversation is
 * refused its claim while the earlier one is assigned, so without a pass the
 * whole conversation waits until each send's settlement deadline fences it.
 * On 2026-12-16 the switch had turned that pass off with the rest of the
 * account controller, and thirteen sends to one seat were fenced in a row while
 * its host was idle and deliverable.
 *
 * This pass is the coordinator's delivery half only: it never advances,
 * creates or cleans up a switch. It can release an unstarted automatic
 * switch whose held messages still belong to the current generation.
 */
import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

import type { SuccessorProviderPort } from "./contracts";
import { reconcileMigrations, type HeldDeliveryPort } from "./coordinator";
import { HELD_DRAIN_PASS_BUDGET_MS, registerAccountMigrationTick } from "./controllerSignal";
import { createMigrationDeliveryPort } from "./deliveryPort";

/** A delivery-only pass reaches no provider; one that tried would be a defect. */
const NO_SUCCESSOR_PROVIDER: SuccessorProviderPort = {
  virtualSource: true,
  create: async () => { throw new Error("the held-delivery drain never creates a successor"); },
  verify: async () => { throw new Error("the held-delivery drain never verifies a successor"); },
};

/** Single-flight, with one trailing pass for requests made while it ran. */
export class HeldDeliveryDrain {
  private running: Promise<void> | null = null;
  private trailing = false;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly delivery: HeldDeliveryPort,
    private readonly passBudgetMs = HELD_DRAIN_PASS_BUDGET_MS,
  ) {}

  tick(): Promise<void> {
    if (this.running) {
      this.trailing = true;
      return this.running;
    }
    this.running = this.runPasses().finally(() => { this.running = null; });
    return this.running;
  }

  private async runPasses(): Promise<void> {
    let failure: unknown = null;
    do {
      this.trailing = false;
      try {
        await withViewerOperation("controller.held-delivery-drain", () => reconcileMigrations(
          NO_SUCCESSOR_PROVIDER, this.delivery, this.registry, { passBudgetMs: this.passBudgetMs, deliveryOnly: true }));
      } catch (error) { failure ??= error; }
    } while (this.trailing);
    if (failure) throw failure;
  }
}

const drainHost = process as typeof process & { __llvHeldDeliveryDrain?: HeldDeliveryDrain };

/** Registers the drain as the process's answer to `requestAccountMigrationTick`
    and runs one pass now, for reservations left assigned across a restart. */
export async function startHeldDeliveryDrain(
  registry: AgentRegistry = agentRegistry(),
  delivery: HeldDeliveryPort = createMigrationDeliveryPort(),
): Promise<HeldDeliveryDrain> {
  await withViewerOperation("registry.prepare", () => registry.prepareReadOnlySnapshot());
  const drain = drainHost.__llvHeldDeliveryDrain ??= new HeldDeliveryDrain(registry, delivery);
  registerAccountMigrationTick(() => drain.tick());
  void drain.tick().catch((error) => {
    console.error("[held delivery drain] initial pass failed", error instanceof Error ? error.message : String(error));
  });
  return drain;
}
