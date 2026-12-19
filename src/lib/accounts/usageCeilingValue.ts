/**
 * The ceiling value rules, apart from the selector so the binding record can
 * validate a stored ceiling without importing the selector that reads it.
 *
 * A ceiling is the share of an account's weekly windows a project's automatic
 * choices may spend. An account with no ceiling of its own has
 * `DEFAULT_USAGE_CEILING`, a code constant read at run time so nothing is
 * migrated and nobody is asked on upgrade; 100 is stored for «Без стелі».
 */
export const DEFAULT_USAGE_CEILING = 95;

/** The ceiling a binding row may store: an integer percent, 1 to 100. */
export function validUsageCeiling(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}
