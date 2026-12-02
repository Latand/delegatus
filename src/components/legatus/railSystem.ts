import type { SeatTickTone } from "@/components/orchestrator/seatTickView";

/** The sidebar's system group after Overview, desktop and phone
    (docs/design/legatus/build-plan.md, slice 4): Legatus and New agent. */
export interface RailSystemRows {
  /** The Legatus screen is the one on show. */
  legatusSelected: boolean;
  /** Forms waiting for the operator across projects: the header's number. */
  needs: number;
  /** Orchestrators working on all machines. */
  working: number;
  /** Legatus's own tick, for the dot in the age slot; null before it is read or while Legatus has no seat. */
  tickTone: SeatTickTone | null;
  onOpenLegatus: () => void;
  onNewAgent: () => void;
}
