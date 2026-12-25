/** The colour of what is left of a limit: the engine's own while there is headroom, then warning and danger. */
export function barColor(leftPercent: number, engineColor: string): string {
  if (leftPercent <= 10) return "var(--color-danger)";
  if (leftPercent <= 30) return "var(--color-warning)";
  return engineColor;
}
