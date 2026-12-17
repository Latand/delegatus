import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, setAgentRegistryForTests } from "../agent/registry";
import { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } from "../agent/registryPerformanceDataset";
import { sessionProjectProjection } from "../session/titleProjection";
import type { FileEntry } from "../types";
import { hostedTranscriptPaths, pinnedPathsFor } from "./index";
import { linkEntries } from "./links";

test("the scanner reads the same archived and live identities without loading the delivery history", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scan-registry-"));
  const before = process.env.LLV_FILE_SCANNER_WORKER;
  try {
    const data = buildRegistryPerformanceDataset(root, scaledRegistryPerformanceShape(0.01), {
      sessionsRoot: path.join(root, "sessions"),
    });
    expect(data.coldRows).toBeGreaterThan(0);
    const read = async (worker: boolean) => {
      if (worker) process.env.LLV_FILE_SCANNER_WORKER = "1";
      else delete process.env.LLV_FILE_SCANNER_WORKER;
      let snapshots = 0, history = 0;
      const registry = new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined, {
        sqliteMode: "sqlite", sqliteFilename: data.filename,
        onSqliteSnapshotLoad: () => { snapshots++; },
        onSqliteRowPayloadRead: (kind, count) => {
          if (kind === "heldDeliveries" || kind === "deliveryOperationOwners") history += count;
        },
      });
      setAgentRegistryForTests(registry);
      try {
        const hosted = [...hostedTranscriptPaths()];
        const pins = [...pinnedPathsFor([data.conversations[0]!.conversationId, data.conversations.at(-1)!.path])];
        const projects = sessionProjectProjection(true);
        const files: FileEntry[] = data.conversationPaths.map(name => ({
          path: name, name, title: "", root: "codex-sessions", project: "fixture", engine: "codex", fmt: "codex",
          kind: "session", parent: null, size: 1, mtime: 1, activity: "recent", proc: null, pid: null,
          model: null, pendingQuestion: null, waitingInput: null, handoff: true,
        }));
        await linkEntries(files, { persist: false });
        const result = { hosted, pins, projects: [...projects.projectByPath], latest: projects.latestPaths,
          archived: [...projects.archivedPaths], handoffs: files.map(row => [row.parent, row.handoff]) };
        return { result, snapshots, history };
      } finally {
        setAgentRegistryForTests(null);
        registry.close();
      }
    };
    const regular = await read(false);
    expect(regular.result.pins).toContain(data.conversations[0]!.path);
    expect(regular.result.hosted.length).toBeGreaterThan(0);
    expect(regular.result.latest.length).toBeGreaterThan(0);
    expect(regular.snapshots).toBeGreaterThan(0);
    const worker = await read(true);
    expect(worker.result).toEqual(regular.result);
    expect(worker.snapshots).toBe(0);
    expect(worker.history).toBe(0);
  } finally {
    if (before === undefined) delete process.env.LLV_FILE_SCANNER_WORKER;
    else process.env.LLV_FILE_SCANNER_WORKER = before;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
