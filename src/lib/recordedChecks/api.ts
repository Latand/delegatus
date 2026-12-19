import { recordedCheckInput } from "./input";
import { openRecordedChecks, readRecorded, recordedExecutionState, RecordedCheckCapacityError, type CheckRow, type RecordedCheckStore } from "./store";
import { handoffRecordedCheck, callingAttempt, verifyLiveCustody, consumerPermitted, receiptReaderPermitted, acknowledgeRecordedCheck } from "./service";
import { observeRecordedCheck } from "./observer";
import { statePath } from "@/lib/configDir";
export class RecordedCheckRefusal extends Error {
  readonly status: number;
  constructor(message: string, options: { status: number }) { super(message); this.status = options.status; }
}

function parseRequest(args: Record<string, unknown>, caller: string) {
  if (!caller) throw new RecordedCheckRefusal("recorded checks require an attributed conversation", { status: 403 });
  const { clientRequestId, ...body } = args;
  if (typeof clientRequestId !== "string" || !clientRequestId || clientRequestId.length > 256) throw new RecordedCheckRefusal("a bounded request identity is required", { status: 400 });
  return { clientRequestId, input: recordedCheckInput.strict().parse(body) };
}

export function readRecordedCheck(args: Record<string, unknown>, caller: string, callerCurrent = () => true) {
  const { input } = parseRequest(args, caller);
  if (input.action !== "read") throw new RecordedCheckRefusal("receipt read requires the read action", { status: 400 });
  const answer = readRecorded(store => {
    const row = input.receiptId ? store.get(input.receiptId) : null;
    if (!row || !receiptReaderPermitted(row, caller)) return null;
    return recordedCheckAnswer(row, input.cursor, store, () => callerCurrent() && receiptReaderPermitted(row, caller));
  }, null);
  if (!answer) throw new RecordedCheckRefusal("recorded check receipt is unavailable to this consumer", { status: 403 });
  return answer;
}

export async function recordedCheck(args: Record<string, unknown>, caller: string): Promise<Record<string, unknown>> {
  if (args?.action === "read") return readRecordedCheck(args, caller);
  const { clientRequestId, input } = parseRequest(args, caller);
  let row;
  if (input.action === "handoff") {
    if (!input.ticket) throw new RecordedCheckRefusal("handoff requires the existing recorded ticket", { status: 400 });
    try {
      row = await handoffRecordedCheck(caller, clientRequestId, input.ticket, { binding: callingAttempt, verify: verifyLiveCustody, observe: observeRecordedCheck });
    } catch (error) {
      if (!(error instanceof RecordedCheckCapacityError)) throw error;
      const binding = callingAttempt(caller);
      const holders = error.holders.filter(holder => holder.project === binding.project);
      return { status: "waiting", execution: "unknown", retryable: true, retryAfterMs: 250,
        reason: "Native custody is still occupied. Retry this ticket with a fresh request identity within its original deadline; keep the stage running.",
        holders: holders.slice(0, 16), holderCount: error.holders.length, truncated: holders.length > 16 };
    }
  } else {
    const store = await openRecordedChecks();
    try { row = input.receiptId ? store.get(input.receiptId) : null; } finally { store.close(); }
    if (!row || !consumerPermitted(row, caller)) throw new RecordedCheckRefusal("recorded check receipt is unavailable to this consumer", { status: 403 });
    if (input.resultRevision === undefined || !input.resultDigest || !input.evidenceDigest || !input.disposition) throw new RecordedCheckRefusal("acknowledgement requires the current result and evidence revision", { status: 400 });
    row = await acknowledgeRecordedCheck(row, caller, { resultRevision: input.resultRevision, resultDigest: input.resultDigest,
      evidenceDigest: input.evidenceDigest, disposition: input.disposition });
  }
  const store = await openRecordedChecks();
  try {
    if (!consumerPermitted(row, caller)) throw new RecordedCheckRefusal("recorded check consumer changed during read", { status: 403 });
    return recordedCheckAnswer(row, input.cursor, store);
  } finally { store.close(); }
}

function recordedCheckAnswer(row: CheckRow, offset: number | undefined, store: RecordedCheckStore, canReturn?: () => boolean) {
  const count = row.result?.evidenceCount ?? 0;
  const start = Math.min(count, offset ?? 0);
  const page = row.result ? store.evidencePage(row.id, row.result.revision, start) : [];
  const cursor = start + page.length;
  const terminal = row.result?.terminal;
  const report = terminal?.report;
  const execution = recordedExecutionState(row);
  if (canReturn && !canReturn()) throw new RecordedCheckRefusal("recorded check consumer changed during read", { status: 403 });
  return ({ receiptId: row.id, status: execution === "not-started" ? "not-started" : row.admission === "accepted" ? "custody-accepted" : "interrupted-unknown",
    execution, executionScope: "this-registered-run",
    deadline: row.descriptor.manifest.deadline, sourceDigest: row.descriptor.descriptorDigest, reason: row.reason,
    observerFault: row.observerFault,
    result: row.result ? { ...row.result, history: undefined, evidence: page,
      terminal: terminal ? { wrapperExit: terminal.wrapperExit, wrapperSignal: terminal.wrapperSignal, dispatch: terminal.dispatch,
        cancellation: terminal.cancellation, closedAt: terminal.closedAt,
        report: report ? { commandExit: report.commandExit, commandSignal: report.commandSignal, cleanup: report.cleanup, phase: report.phase, kind: report.kind } : null } : null } : null,
    evidenceDirectory: statePath("evidence", "recorded-checks", row.binding.pipeline, row.id),
    acknowledgement: row.acknowledgement, notification: row.notification ? { state: row.notification.state, operation: row.notification.operation } : null,
    cursorClamped: offset !== undefined && start !== offset,
    truncated: cursor < count, nextCursor: cursor < count ? cursor : null });
}
