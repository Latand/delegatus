/*
 * What memory selection shares of the retired «Asks you» classifier
 * (docs/research/attention-classifier.md §2): the Jev model and OpenRouter's
 * decisions endpoint it is priced against, the error a call reports with what
 * it may have cost, and the redaction applied before any text leaves the
 * machine. The «Asks you» statements and their call were removed with the
 * feature (operator, 2026-12-04); nothing here sends a request.
 */

export const JEV_MODEL = "typesafe/jev-1.13";
export const JEV_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
/** USD per input token; output is free (§2). */
export const JEV_INPUT_PRICE_USD = 0.042e-6;

export class JevError extends Error {
  constructor(
    readonly code: "timeout" | "http" | "shape" | "network",
    message: string,
    readonly status: number | null = null,
    /** What the provider reported billing for a call whose answer could not
        be used; null when it may have billed and did not say. */
    readonly billedUsd: number | null = null,
  ) {
    super(message);
    this.name = "JevError";
  }
}

/** What a failed call counts against the cap. An error status bills nothing;
    any other failure counts what the provider reported, or else the most the
    call could have billed. */
export function jevFailureCostUsd(error: unknown, ceilingUsd: number): number {
  if (error instanceof JevError) {
    if (error.code === "http") return 0;
    return error.billedUsd ?? ceilingUsd;
  }
  return ceilingUsd;
}

/** The redaction the evaluation applied before any text left the machine:
    addresses, key-shaped strings, long opaque tokens, home paths, and memory
    citation blocks. */
export function redactForClassifier(text: string): string {
  return text
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g, "")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/\b(sk-[\w-]{10,}|gh[pousr]_\w{20,}|xox[\w-]{10,}|AIza[\w-]{20,}|ssh-(ed25519|rsa) [A-Za-z0-9+/=]{20,})/g, "<secret>")
    .replace(/\b[A-Za-z0-9+/_=-]{40,}\b/g, "<blob>")
    .replace(/\/(?:home|Users)\/[^/\s]+/g, "~");
}

/** A long message goes as its first 1,000 and last 3,000 characters (§3). */
export function classifierText(text: string): string {
  const redacted = redactForClassifier(text).trim();
  return redacted.length <= 4_000 ? redacted : `${redacted.slice(0, 1_000)} … ${redacted.slice(-3_000)}`;
}
