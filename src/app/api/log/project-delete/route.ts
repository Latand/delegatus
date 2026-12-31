import { requestWorkspaceScope, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";
import fs from "node:fs/promises";

import { NextRequest, NextResponse } from "next/server";

import { seatProjectNow } from "@/lib/orchestrator/seatProjectIdentity";
import { readOrchestratorSeatStore } from "@/lib/orchestrator/seatStore";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { projectRemoval } from "@/lib/projects/curation";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { listFiles } from "@/lib/scanner";
import { catalogEntryToFileEntry, conversationCatalogGeneration, conversationCatalogSnapshot } from "@/lib/scanner/conversationCatalog";
import { isDeletableProjectTranscript, ownerTranscriptMayExist, transcriptDeletionBlocker } from "@/lib/scanner/deleteSafety";
import { projectForCwd } from "@/lib/scanner/describe";
import { removeProjectTranscriptsFromDisk } from "@/lib/scanner/deleteTranscript";
import { refreshConversationCatalog } from "@/lib/scanner/discover";
import { agentProcesses } from "@/lib/scanner/process";
import { pathAllowed } from "@/lib/scanner/roots";
import { claudeSubagentOwnerPath, transcriptProcessMayBeRunning } from "@/lib/scanner/transcripts";
import { overlaySessionProjects } from "@/lib/session/titleProjection";
import type { ApiError } from "@/lib/types";

import { projectDeletionMembershipMatches } from "./membership";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PROJECT_PATHS = 10_000;

async function workspacePOST(req: NextRequest): Promise<NextResponse<{ ok: true; deleted: number } | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
  const project = (body as { project?: unknown } | null)?.project;
  const paths = (body as { paths?: unknown } | null)?.paths;
  const retained = (body as { retained?: unknown } | null)?.retained ?? [];
  const validPaths = (value: unknown): value is string[] => Array.isArray(value) && value.length <= MAX_PROJECT_PATHS
    && value.every(target => typeof target === "string" && target.length > 0 && target.length <= 16_384);
  if (typeof project !== "string" || !project.trim() || !validPaths(paths) || !validPaths(retained)) {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
  const targets = [...new Set(paths)];
  const keep = new Set(retained);
  const keys = projectAliasKeys(project);
  const canonical = keys[0]!;
  const members = new Set(keys);
  const changed = () => NextResponse.json({ error: "project changed — refresh and try again", code: "PROJECT_CHANGED" }, { status: 409 });

  const active = () => NextResponse.json({ error: "agent is still running", code: "PROJECT_ACTIVE" }, { status: 409 });

  function guard() {
    const scope = requestWorkspaceScope(req);
    if (scope && keys.some(key => !scope.canAct(key))) return workspaceDenied();
    const current = projectAliasKeys(canonical);
    if (current[0] !== canonical || current.length !== keys.length || current.some(key => !members.has(key))) return changed();
    const { file, unreadable } = readOrchestratorSeatStore(["slots"]);
    if (!file || unreadable.length) return NextResponse.json({ error: "could not verify project seats" }, { status: 503 });
    if (keys.some(key => Object.hasOwn(file.pending, key) || Object.hasOwn(file.seats, key))
      || Object.values(file.seats).some(seat => members.has(seatProjectNow(seat)))) {
      return NextResponse.json({ error: "remove the project orchestrator first", code: "PROJECT_SEAT" }, { status: 409 });
    }
    if (agentProcesses(true).some(proc => proc.cwd && members.has(projectForCwd(proc.cwd) ?? ""))) return active();
  }

  // An incomplete discovery leaves the previous catalog published. It cannot
  // establish that an empty request is still safe.
  async function checkMembership(expected: readonly string[]) {
    const generation = conversationCatalogGeneration();
    await refreshConversationCatalog();
    if (conversationCatalogGeneration() === generation) return false;
    const catalog = conversationCatalogSnapshot().map(catalogEntryToFileEntry);
    overlaySessionProjects(catalog);
    const current = catalog.filter(entry => members.has(entry.project));
    return projectDeletionMembershipMatches(new Set(expected), current.filter(isDeletableProjectTranscript))
      && projectDeletionMembershipMatches(keep, current.filter(entry => !isDeletableProjectTranscript(entry)));
  }

  const refusal = guard();
  if (refusal) return refusal;
  const removal = projectRemoval(keys);
  if (!targets.length && !removal.registered) return changed();
  if (!await checkMembership(targets)) return changed();
  for (const target of targets) {
    const stat = await fs.stat(target).catch(() => null);
    if (!stat?.isFile() || !pathAllowed(target)) return NextResponse.json({ error: "path not allowed" }, { status: 403 });
  }
  // Recheck the process and owner evidence at staging, including a project
  // whose only sessions are read-only. Only ordinary paths reach disk cleanup.
  for (let pass = 0; pass < 2; pass++) {
    const ownerExists = new Map<string, boolean>();
    for (const target of targets) {
      const owner = claudeSubagentOwnerPath(target);
      if (owner && !ownerExists.has(owner)) ownerExists.set(owner, await ownerTranscriptMayExist(owner, fs.stat));
    }
    const entries = await listFiles({ pins: [...targets, ...keep, ...ownerExists.keys()] });
    if (pass === 1 && !await checkMembership(targets)) return changed();
    overlaySessionProjects(entries);
    if (entries.some(entry => members.has(entry.project) && (entry.proc === "running" || entry.activity === "live"))) {
      return active();
    }
    const processes = agentProcesses(true);
    const dependencies = {
      list: async () => entries,
      ownerPath: claudeSubagentOwnerPath,
      ownerExists: async (owner: string) => ownerExists.get(owner) ?? false,
      processMayBeRunning: (entry: (typeof entries)[number]) => transcriptProcessMayBeRunning(entry, processes),
    };
    for (const target of targets) {
      const blocker = await transcriptDeletionBlocker(target, dependencies);
      if (blocker) return NextResponse.json({ error: blocker, code: "PROJECT_ACTIVE" }, { status: 409 });
    }
  }
  const blocked = guard();
  if (blocked) return blocked;
  try {
    if (targets.length) {
      await removeProjectTranscriptsFromDisk(targets);
      // Publish the new membership before an immediate create in the same folder.
      if (!await checkMembership([])) return changed();
      const last = guard();
      if (last) return last;
    }
    if (!removal.commit()) return changed();
  } catch {
    return NextResponse.json({ error: "could not delete project" }, { status: 500 });
  }
  return NextResponse.json({ ok: true as const, deleted: targets.length, projects: keys });
}

export const POST = workspaceRoute("/api/log/project-delete", workspacePOST);
