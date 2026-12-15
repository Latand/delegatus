import type { Stats } from "node:fs";
import path from "node:path";
import { reachForMaterials } from "@/lib/artifact/materialGit";
import { materialKey } from "@/lib/artifact/materialReceipts";
import { retainedSource } from "@/lib/artifact/materialWitness";
import { MATERIAL_HEADER } from "@/lib/artifact/materialSource";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { pictureStamp, reportBinding, reportMediaRoot, reportRecord, type ReportMediaRow } from "./lookup";

/** The same independent key check gates proof headers and copies into Done. */
export async function reportCapture(row: ReportMediaRow, requested: string, mention?: string):
  Promise<{ expectedKey?: string; source?: ReportMediaRow["source"] }> {
  if (!mention || row.mention !== mention || row.path !== requested || row.hiddenPathPolicy !== 2) return {};
  const digest = row.file.slice(0, 64);
  let expectedKey: string | undefined;
  if (row.lane && row.stamp && row.captureBinding && row.identity === "bound") {
    try {
      const { findPipelineRecord } = await import("@/lib/pipelines/store");
      const lane = findPipelineRecord(row.lane);
      if (lane) {
        const key = materialKey(lane, requested, row.stamp, digest);
        if (row.captureBinding === reportBinding(mention, requested, key)) expectedKey = key;
      }
    } catch { /* Missing provenance cannot invalidate an admitted copy. */ }
  }
  return { expectedKey, source: retainedSource(row.source, digest, row.witness, row.lane, expectedKey, row.stamp) };
}

/** Called only after regular file, workspace, type and descriptor admission.
 * The client binds the proof to the bytes of this response by SHA-256.
 * A hash URL alone cannot select one of several different source items. */
export async function pictureProof(request: Request, requested: string, place: string, stat: Stats, mention?: string) {
  if ((!mention && new URL(request.url).searchParams.has("live")) || request.signal.aborted || request.headers.get(MATERIAL_HEADER) !== "1" || stat.size > 64 * 1024 * 1024) return null;
  try {
    const row = reportRecord(requested, mention);
    if (!row || row.hiddenPathPolicy !== 2 || row.bytes !== stat.size) return null;
    if (place === requested ? row.stamp !== pictureStamp(stat) : path.join(reportMediaRoot(), row.file) !== place) return null;
    const sha256 = row.file.slice(0, 64);
    const { source } = await reportCapture(row, requested, mention);
    if (!source) return { sha256, source: { kind: "unknown" as const } };
    if (source.kind === "external" || !source.lane) return { sha256, source };
    const { findPipelineRecord } = await import("@/lib/pipelines/store");
    const lane = findPipelineRecord(source.lane);
    if (!lane || row.lane !== source.lane || (source.kind === "checkout"
      && (!row.stamp || row.witness?.key !== materialKey(lane, requested, row.stamp, sha256)))) return { sha256, source: { kind: "unknown" as const } };
    const allowed = () => {
      const workspace = requestWorkspaceScope(request);
      return !workspace || (workspace.canReadFile(lane.project) && workspace.canReadFile(row.project));
    };
    if (!allowed()) return null;
    const reach = source.kind === "checkout"
      ? (await reachForMaterials([source], lane.project, request.signal))[source.revision] : undefined;
    const current = reportRecord(requested, mention);
    const owner = findPipelineRecord(source.lane);
    if (!owner || owner.project !== lane.project || owner.createdAt !== lane.createdAt) return null;
    if (request.signal.aborted || !current || current.file !== row.file || current.stamp !== row.stamp
      || current.captureBinding !== row.captureBinding || current.identity !== row.identity || current.project !== row.project || current.hiddenPathPolicy !== 2 || current.lane !== row.lane
      || current.witness?.signature !== row.witness?.signature || JSON.stringify(current.source) !== JSON.stringify(source) || !allowed()) return null;
    return { sha256, source, reach };
  } catch { return null; }
}
