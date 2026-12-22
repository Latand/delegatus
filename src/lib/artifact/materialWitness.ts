import { createHash, createPublicKey, verify } from "node:crypto";
import { isMaterialSource, sourceForDigest, type MaterialSource } from "./materialSource";

/** Signed by an independent controller outside the checkout. The driver
 * cannot supply the trust anchor. No signer or private key in the Viewer.
 * Resource digests cover the ordered request/response manifests observed
 * at build and browser load. Completion covers the closed encoder output. */
export interface MaterialReceipt {
  key: string;
  writer: string;
  epoch: number | null;
  registration: string;
  stamp: string;
  source: Extract<MaterialSource, { kind: "checkout" }>;
  producer: "screenshot" | "playwright" | "screencast";
  build: string;
  dependencies: string;
  expectedResources: string;
  loadedResources: string;
  completedDigest: string;
  signature: string;
}

export const MAX_RECEIPT_BYTES = 2048;

export function witnessMessage(row: Omit<MaterialReceipt, "signature">) {
  const { lane, branch, revision, tree, digest } = row.source;
  return Buffer.from(JSON.stringify(["delegatus.capture.v1", row.key, row.writer, row.epoch, row.registration, row.stamp, lane,
    branch, revision, tree, digest, row.producer, row.build, row.dependencies,
    row.expectedResources, row.loadedResources, row.completedDigest]));
}

export function witnessed(row: MaterialReceipt): boolean {
  const pin = process.env.LLV_MATERIAL_WITNESS_PUBLIC_KEY;
  if (!pin || pin.length > 256 || !row || Object.keys(row).length !== 13 || !isMaterialSource(row.source) || row.source.kind !== "checkout"
    || !(row.epoch === null || Number.isSafeInteger(row.epoch)) || typeof row.registration !== "string"
    || !Number.isFinite(Date.parse(row.registration)) || row.registration.length > 40
    || ![row.key, row.writer, row.stamp, row.build, row.dependencies, row.expectedResources, row.loadedResources, row.completedDigest]
      .every(value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value))
    || row.loadedResources !== row.expectedResources || row.completedDigest !== row.source.digest
    || !["screenshot", "playwright", "screencast"].includes(row.producer)
    || typeof row.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(row.signature)) return false;
  try {
    const key = createPublicKey({ format: "der", type: "spki", key: Buffer.from(pin, "base64") });
    return key.asymmetricKeyType === "ed25519" && verify(null, witnessMessage(row), key, Buffer.from(row.signature, "base64"));
  } catch { return false; }
}

/** Legacy Done URL component. Only the independent expected key can
 * authorize the witness. This signature hash keeps existing links stable. */
export function captureId(receipt: MaterialReceipt) {
  return createHash("sha256").update(receipt.signature).digest("hex");
}

export function retainedSource(value: unknown, digest: string, receipt?: MaterialReceipt, lane?: string, expectedKey?: string, stamp?: string) {
  const source = sourceForDigest(value, digest);
  if (source?.kind !== "checkout") return source;
  if (!expectedKey || !receipt || receipt.key !== expectedKey || !witnessed(receipt) || lane !== source.lane || (stamp !== undefined && receipt.stamp !== stamp)) return;
  const signed = receipt.source;
  if (signed.lane === source.lane && signed.branch === source.branch && signed.revision === source.revision
    && signed.tree === source.tree && signed.digest === digest) return source;
}
