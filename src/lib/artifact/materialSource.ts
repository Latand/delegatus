import { sha256Blocks } from "@/lib/runtime/deliveryDedup";

/** Only a capture-time receipt binds the checkout to this digest. An ancestry
 * answer describes one subsequent observation and is never part of a replica. */
export type MaterialSource =
  | { kind: "external" }
  | { kind: "unknown"; lane?: string }
  | { kind: "checkout"; digest: string; lane: string; branch: string; revision: string; tree: "clean" | "dirty" };

export const MATERIAL_HEADER = "x-delegatus-material";
export type MaterialReach = { branch: string; tip: string; contains: boolean };
export type MaterialReading = { source?: MaterialSource; reach?: MaterialReach };

export const laneId = /^(?:[a-f0-9]{8}|[a-f0-9]{16})$/;
export const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const sensitive = /token|secret|password|credential|gh[pousr][_-]|github[_-]pat|(?:^|\/|[-_.])sk[-_]|[a-z0-9]{24}/i;

export function publicDefaultBranch(value: unknown): value is string {
  return typeof value === "string" && value !== "HEAD" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(value)
    && !sensitive.test(value);
}

export function isMaterialReach(value: unknown): value is MaterialReach {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return publicDefaultBranch(item.branch) && typeof item.tip === "string" && commitId.test(item.tip)
    && typeof item.contains === "boolean";
}

/** Only the server's pipeline branch format is public. Arbitrary ref
 * strings can carry credentials, private paths or control characters. */
export function publicLaneBranch(branch: string, lane: string): boolean {
  return laneId.test(lane) && branch.endsWith("-" + lane)
    && /^pipeline\/[a-z0-9][a-z0-9-]{0,39}-(?:[a-f0-9]{8}|[a-f0-9]{16})$/.test(branch)
    && !sensitive.test(branch);
}

/** Delivery authority is checked by the writer. Only generated pipeline
 * names are disclosed, even when the previous owner was a different lane. */
export function publicDeliveryBranch(branch: string): boolean {
  return /^pipeline\/[a-z0-9][a-z0-9-]{0,39}-[a-z0-9]{8,16}$/.test(branch) && !sensitive.test(branch);
}

export function isMaterialSource(value: unknown): value is MaterialSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const keys = Object.keys(item);
  if (!keys.includes("kind")) return false;
  if (item.kind === "external") return keys.length === 1;
  if (item.kind === "unknown" && keys.length === 1) return true;
  if (!keys.includes("lane") || typeof item.lane !== "string" || !laneId.test(item.lane)) return false;
  if (item.kind === "unknown") return keys.length === 2;
  return item.kind === "checkout" && keys.length === 6 && keys.includes("digest")
    && typeof item.digest === "string" && /^[a-f0-9]{64}$/.test(item.digest) && keys.includes("branch") && keys.includes("tree")
    && keys.includes("revision") && typeof item.branch === "string"
    && publicDeliveryBranch(item.branch) && typeof item.revision === "string" && commitId.test(item.revision)
    && (item.tree === "dirty" || item.tree === "clean");
}

export function sourceForDigest(source: unknown, digest: string): MaterialSource | undefined {
  return isMaterialSource(source) && (source.kind !== "checkout" || source.digest === digest) ? source : undefined;
}

async function digestHex(bytes: ArrayBuffer, subtle: SubtleCrypto | null) {
  if (subtle) {
    const hash = new Uint8Array(await subtle.digest("SHA-256", bytes));
    return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  }
  const digest = sha256Blocks(new Uint8Array(bytes));
  for (;;) {
    const step = digest.next();
    if (step.done) return step.value;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
}

/** One bounded response, including the displayed bytes. Never annotate a
 * later file at the same path or consult an arbitrary URL for metadata. */
export async function confirmedPicture(response: Response, blob: Blob, subtle: SubtleCrypto | null = globalThis.crypto?.subtle ?? null): Promise<MaterialReading | undefined> {
  const raw = response.headers.get(MATERIAL_HEADER);
  if (!raw || blob.size > 64 * 1024 * 1024) return;
  try {
    const { source, reach, sha256 } = JSON.parse(raw);
    if (!isMaterialSource(source) || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return;
    if (!sourceForDigest(source, sha256) || await digestHex(await blob.arrayBuffer(), subtle) !== sha256) return;
    if (source.kind !== "checkout" || !isMaterialReach(reach)) return { source };
    return { source, reach };
  } catch { return; }
}
