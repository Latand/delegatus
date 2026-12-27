import { activityFactsFromRecords } from "@/lib/lifecycle/agentActivityEvidence";
import type { FileEntry } from "../types";
import { activityVerdict, tailRecordsResult, transcriptTurnResult } from "./activity";
import { ctxFor } from "./context";
import { entryEffortResult } from "./effort";
import { entryModelsResult } from "./model";
import { goalFor, planFor } from "./plan";
import { lastAgentWorkAtFor, lastAssistantMessageAtFor, lastTurnFor } from "./turnDuration";
import { pendingWakeupFor } from "./wakeup";

/** What one transcript says about itself, read from its cached tail window.
    The board scan and the single-conversation entry both take their turn, model
    and context readings here, so they cannot disagree about the same bytes. */
export function hydrateTranscriptFacts(entry: FileEntry, options: { tailOnly?: boolean } = {}): void {
  const verdict = activityVerdict(entry.root, entry.path, entry.mtime, entry.size);
  entry.activity = verdict.state;
  entry.activityReason = verdict.reason;
  entry.derivationComplete = verdict.complete;
  if (entry.engine === "opencode") return;
  if (entry.path.endsWith(".jsonl") && entry.engine !== "shell") {
    const authoritative = transcriptTurnResult(entry.path, entry.size, entry.mtime * 1000, entry.engine);
    entry.derivationComplete &&= authoritative.complete;
    if (authoritative.complete) {
      entry.authoritativeTurn = authoritative.turn;
      entry.recoveryReleased = authoritative.recoveryReleased;
    }
  }
  const models = entryModelsResult(entry, options.tailOnly);
  entry.model = models.value.display;
  entry.launchModel = models.value.launch;
  entry.derivationComplete &&= models.complete;
  const effort = entryEffortResult(entry, options.tailOnly);
  entry.effort = effort.value;
  entry.derivationComplete &&= effort.complete;
  entry.plan = planFor(entry);
  entry.goal = goalFor(entry);
  entry.ctx = ctxFor(entry);
  entry.lastTurn = lastTurnFor(entry);
  if (entry.engine === "claude" || entry.engine === "codex") {
    const tail = tailRecordsResult(entry.path, entry.size, entry.mtime * 1000);
    if (tail.complete) {
      const facts = activityFactsFromRecords(tail.records);
      facts.turnBoundaryVerified = !tail.prefixTruncated || facts.turnBoundaryFound === true;
      entry.agentActivity = facts;
    } else entry.agentActivity = { lastRecordAt: null, turnBoundaryVerified: false };
  }
  entry.lastAssistantMessageAt = lastAssistantMessageAtFor(entry);
  entry.lastAgentWorkAt = lastAgentWorkAtFor(entry);
  entry.pendingWakeup = pendingWakeupFor(entry);
}
