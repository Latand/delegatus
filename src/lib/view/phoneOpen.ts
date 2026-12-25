import { ViewValidationError } from "./validation";

/**
 * How a phone's board opened: whether its first card came from the board saved
 * in the browser, and how long after the page was opened it stood on the
 * screen (`src/lib/client/phoneOpen.ts` reports it, once per page). The record
 * stays on this installation and answers one question: which open do people
 * really get, a repeat or a first one. It holds no project, address, text,
 * device or member. The wire shape is closed: an unknown key is refused.
 */
export interface PhoneOpenReport {
  schemaVersion: 1;
  /** The first card came from the browser's saved board. */
  saved: boolean;
  /** Milliseconds from the start of the navigation to the first card. */
  ms: number;
  /** The page was in the background for a part of that time. */
  hidden: boolean;
}

export const MAX_PHONE_OPEN_BYTES = 256;
export const MAX_PHONE_OPEN_MS = 600_000;

const KEYS = ["schemaVersion", "saved", "ms", "hidden"];

export function validatePhoneOpen(value: unknown): PhoneOpenReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ViewValidationError("INVALID_REQUEST", "invalid request");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !KEYS.includes(key))) throw new ViewValidationError("INVALID_REQUEST", `unknown key (allowed: ${KEYS.join(", ")})`);
  const { schemaVersion, saved, ms, hidden } = body;
  if (schemaVersion !== 1) throw new ViewValidationError("UNSUPPORTED_SCHEMA_VERSION", "schemaVersion must be 1");
  if (typeof saved !== "boolean" || typeof hidden !== "boolean") throw new ViewValidationError("INVALID_REQUEST", "saved and hidden are booleans");
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > MAX_PHONE_OPEN_MS) throw new ViewValidationError("INVALID_REQUEST", "invalid ms");
  return { schemaVersion, saved, ms, hidden };
}
