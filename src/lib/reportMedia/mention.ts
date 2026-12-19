import { sha256Hex } from "@/lib/runtime/deliveryDedup";

/** An opaque record selector. Never grants access or supplies provenance. */
export const mentionPattern = /^[a-f0-9]{64}$/;
// Only a digest selects bytes. These terminal outcomes travel with the
// event even when the picture store itself could not be written.
export const materialOutcome = /^(?:[a-f0-9]{64}(?:\.missing-[a-f0-9]{16}|\.missing-sides-[0-9]{1,64})?|unavailable-(?:unbound|unprepared|missing|busy|expired|write|owner|ledger|changed))$/;
// Only definitive journal replies may end a retry. Transport failures retry
// the same event with its original outcome.
export const MATERIAL_CONFLICT = "material event does not match the retained receipt";
export const MATERIAL_EXPIRED = "material receipt is outside retained history";
export const MATERIAL_OVERSIZE = "material event envelope exceeds its bound";
export function unavailablePicture(error: unknown): PictureFailure {
  const reason = error instanceof Error ? error.message : "";
  if ((error instanceof Error && error.name === "RegistryWriterBusyError") || /busy|locked/i.test(reason)) return "unavailable-busy";
  if (/owner changed|writer unavailable/.test(reason)) return "unavailable-owner";
  if (/event ledger/.test(reason)) return "unavailable-ledger";
  if ((error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError") return "unavailable-expired";
  return "unavailable-write";
}

export const stageMention = (lane: string, seq: number) => sha256Hex(JSON.stringify(["stage", lane, seq]));
export const chatMention = (conversation: string, item: string) => sha256Hex(JSON.stringify(["chat", conversation, item]));
export const bridgeMention = (id: number) => sha256Hex(JSON.stringify(["bridge", id]));

// Persistent codes, in first-written order. Zero names a retained copy.
// The old missing mask remains readable. Only the bare selector reaches HTTP.
const failures = ["unavailable-missing", "unavailable-changed", "unavailable-write", "unavailable-expired",
  "unavailable-busy", "unavailable-owner", "unavailable-ledger", "unavailable-unbound", "unavailable-unprepared"] as const;
export type PictureFailure = typeof failures[number];

export function validPictureFailures(value: unknown): value is Record<string, PictureFailure> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.length <= 64 && entries.every(([key, reason]) =>
    mentionPattern.test(key) && failures.includes(reason));
}

export function pictureOutcome(mention: string, paths: readonly string[], saved: readonly string[],
  reasons?: ReadonlyMap<string, PictureFailure>, fallback: PictureFailure = "unavailable-missing") {
  const kept = new Set(saved);
  const codes = paths.slice(0, 64).map(file => kept.has(file) ? 0 : failures.indexOf(reasons?.get(file) ?? fallback) + 1);
  if (!codes.length) return fallback;
  if (codes.every(code => code === 0)) return paths.length > 64 ? mention + ".missing-0000000000000000" : mention;
  if (codes.every(code => code === codes[0])) return failures[codes[0]! - 1]!;
  if (codes.every(code => code === 0 || code === 1)) {
    const mask = codes.reduce<bigint>((mask, code, i) => mask | (BigInt(code) << BigInt(i)), BigInt(0));
    return mention + ".missing-" + mask.toString(16).padStart(16, "0");
  }
  return mention + ".missing-sides-" + codes.join("");
}

export function pictureSelector(outcome: string) {
  return materialOutcome.test(outcome) ? outcome.split(".")[0]! : "unavailable-unbound";
}

export function sideOutcome(outcome: string, position: number) {
  const selector = pictureSelector(outcome);
  if (!mentionPattern.test(selector)) return selector;
  if (!Number.isInteger(position) || position < 0 || position >= 64) return "unavailable-missing";
  const codes = outcome.split(".missing-sides-")[1];
  if (codes) return codes[position] === "0" ? selector : failures[Number(codes[position]) - 1] ?? "unavailable-missing";
  const mask = outcome.split(".missing-")[1];
  return mask && (BigInt("0x" + mask) & (BigInt(1) << BigInt(position))) ? "unavailable-missing" : selector;
}
