import fs from "node:fs";

/** Records in the shape the Antigravity host writes to `events.jsonl`; every
    id and text here is invented. */
let serial = 0;
const record = (type: string, ts: number, data: Record<string, unknown>) => ({
  schemaVersion: 1, type, id: `event-${++serial}`, timestamp: new Date(ts).toISOString(), data,
});
const turnId = "antigravity:1-fixture";

export const gemini = {
  start: (ts: number) => record("session.start", ts, { sessionId: "gemini-session", cwd: "/repo" }),
  asked: (ts: number, content: string, entryId = "operation-first") =>
    record("user.message", ts, { turnId, entryId, content, imageCount: 0, acceptedAt: new Date(ts).toISOString() }),
  turnStart: (ts: number) => record("assistant.turn_start", ts, { turnId }),
  toolStart: (ts: number, toolCallId: string) =>
    record("tool.execution_start", ts, { turnId, toolCallId, toolName: "view_file", kind: "read", title: "Read a file", arguments: {} }),
  toolEnd: (ts: number, toolCallId: string, output = "ok") =>
    record("tool.execution_complete", ts, { turnId, toolCallId, status: "completed", exitCode: 0, isError: false, output }),
  message: (ts: number, content: string) =>
    record("assistant.message", ts, { turnId, messageId: `message-${ts}`, content, model: "gemini-test", effort: "high" }),
  turnEnd: (ts: number) => record("assistant.turn_end", ts, { turnId, stopReason: "end_turn" }),
  abort: (ts: number, reason: string) => record("abort", ts, { turnId, reason }),
  error: (ts: number, code: string, message: string) => record("session.error", ts, { turnId, code, message }),
  quotaExhausted: (ts: number, resetsAt: number | null) => record("session.quota_exhausted", ts,
    { turnId, code: "-32000", message: "Individual quota reached.", resetsAt, windowMinutes: 300, usedPercent: 100, observedAt: ts / 1_000 }),
  shutdown: (ts: number) => record("session.shutdown", ts, {}),
};

/** The notice line as the CLI appends it to a message. */
export const GEMINI_QUOTA_LINE = "\n\u26a0 Individual quota reached. Upgrade the plan for more. Resets in 2h30m.\n";

export function writeGemini(file: string, records: readonly Record<string, unknown>[]): string {
  fs.writeFileSync(file, records.map(item => `${JSON.stringify(item)}\n`).join(""));
  return file;
}
