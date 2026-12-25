/*
 * The currency a component's `unit` names, as an ISO 4217 code, or null. An
 * agent writes either the sign ("$", "€", "£", "₴") or the code ("USD",
 * "uah"); both format as money in the reader's locale, so a currency is
 * written once, on the number, and never again as an axis title.
 */

const SIGNS: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP", "₴": "UAH", "грн": "UAH" };

const known = new Map<string, boolean>();

export function currencyCode(unit: string | undefined): string | null {
  if (!unit) return null;
  const trimmed = unit.trim();
  if (SIGNS[trimmed]) return SIGNS[trimmed]!;
  const code = trimmed.toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return null;
  let valid = known.get(code);
  if (valid === undefined) {
    try { valid = Intl.supportedValuesOf("currency").includes(code); } catch { valid = false; }
    known.set(code, valid);
  }
  return valid ? code : null;
}
