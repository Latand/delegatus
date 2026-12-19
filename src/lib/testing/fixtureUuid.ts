/** Stable synthetic UUIDs for fixtures that reopen the same session or render. */
export function fixtureUuid(index: number): string {
  return ["00000000", "0000", "4000", "8000", String(index).padStart(12, "0")].join("-");
}
