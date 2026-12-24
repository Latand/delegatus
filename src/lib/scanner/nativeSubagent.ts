import type { FileEntry } from "@/lib/types";

import { claudeSubagentLineage } from "./claudeNative";

/** Whether a scanned row is a subagent its own engine started, read from the
    transcript alone: a Claude file under its session's `subagents/` folder, or
    a Codex thread whose first record names a parent thread. */
export function isNativeSubagentTranscript(file: Pick<FileEntry, "root" | "name" | "nativeParentThreadId">): boolean {
  if (file.root === "claude-projects") return claudeSubagentLineage(file.name) !== null;
  return file.root === "codex-sessions" && Boolean(file.nativeParentThreadId);
}
