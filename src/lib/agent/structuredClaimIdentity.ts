import type { ProcessIdentity } from "@/lib/processIdentity";

export const STRUCTURED_CLAIM_PREFIX = "structured-host:";

export function structuredClaimIdentity(owner: string): ProcessIdentity | null {
  if (!owner.startsWith(STRUCTURED_CLAIM_PREFIX)) return null;
  try {
    const identity = JSON.parse(owner.slice(STRUCTURED_CLAIM_PREFIX.length)) as Partial<ProcessIdentity>;
    return Number.isInteger(identity.pid) && identity.pid! > 0
      ? {
          pid: identity.pid!,
          startIdentity: typeof identity.startIdentity === "string" ? identity.startIdentity : null,
          ...(typeof identity.bootEpoch === "string" ? { bootEpoch: identity.bootEpoch } : {}),
        }
      : null;
  } catch {
    return null;
  }
}
