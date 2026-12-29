import type { TFunction } from "@/lib/i18n";
import type { TelegramPhase } from "@/lib/telegram/contracts";

/* How a connection phase reads, on the footer row and in the panel it opens.
   Every phase has a `telegram.status.<phase>` message in both dictionaries
   (proven by the render tests), so the key is derived rather than tabulated. */
export function statusKey(phase: TelegramPhase): Parameters<TFunction>[0] {
  return `telegram.status.${phase}` as Parameters<TFunction>[0];
}

export function phaseColor(phase: TelegramPhase): string {
  if (phase === "connected") return "var(--color-success)";
  if (phase === "expired") return "var(--color-warning)";
  if (phase === "error") return "var(--color-danger)";
  if (phase === "disconnected") return "transparent";
  return "var(--color-accent)";
}
