import { copilotTurnWindow } from "@/lib/scanner/copilotNative";
import { emptyBackgroundTaskLedger, foldBackgroundTaskRecords, pendingBackgroundTasks } from "@/lib/pipelines/backgroundTasks";
import { recordValue, recordsValue } from "@/lib/scanner/json";
import { classifyTurnRecord, turnRecordTimestamp } from "@/lib/turnRecords";
import { claudeOpenMessageIds } from "@/lib/agentState/nativeTurnState";
import { isAgentWorkRecord } from "@/lib/scanner/turnDuration";
import { turnStateFromRecords } from "@/lib/accounts/migration/turnState";
import { checkCommand, waitShapedCall, type AgentActivityFacts } from "./agentActivity";

/** Native tool identities keep concurrent calls and their results separate. */
export function activityFactsFromRecords(records: Record<string, unknown>[], nowMs = Date.now(), engine?: "claude" | "codex" | "copilot"): AgentActivityFacts {
  const calls = new Map<string, { call: NonNullable<AgentActivityFacts["openCall"]>; at: number }>();
  const taskLabels = new Map<string, string>();
  const recordTimes = records.map(record => Date.parse(String(record.timestamp ?? ""))).filter(at => Number.isFinite(at) && at <= nowMs);
  const lastRecordAt = recordTimes.reduce<number | null>((latest, at) => Math.max(latest ?? 0, at), null);
  const codex = engine ? engine === "codex" : records.some(record => record.type === "response_item" || record.type === "event_msg");
  let currentRecords = records;
  let turnStartedAt: number | null = null;
  let turnBoundaryFound = false;
  let stopContradicted = false;
  if (engine === "copilot") {
    currentRecords = records.slice(copilotTurnWindow(records).start);
    turnBoundaryFound = currentRecords[0]?.type === "user.message";
    if (turnBoundaryFound) turnStartedAt = turnRecordTimestamp(currentRecords[0]?.timestamp);
  } else if (!codex) {
    const tools = claudeOpenMessageIds(records);
    let start = 0;
    for (const [index, record] of records.entries()) {
      const facts = classifyTurnRecord(record, false);
      const message = recordValue(record.message);
      const toolBlock = facts.assistantRecord && facts.closes && (
        (typeof message?.id === "string" && tools.has(message.id))
        || recordsValue(message?.content).some(part => part.type === "tool_use"));
      if (toolBlock) stopContradicted = true;
      else if (facts.closes || facts.fails || facts.starts || facts.assistantRecord) stopContradicted = false;
      if (facts.fails || (facts.closes && !toolBlock)) {
        start = index + 1;
        turnBoundaryFound = false;
        turnStartedAt = null;
      } else if (facts.starts && !turnBoundaryFound) {
        // Record order separates successive turns even on a coarse or skewed clock.
        start = index;
        turnBoundaryFound = true;
        turnStartedAt = facts.timestampMs;
      }
    }
    currentRecords = records.slice(start);
  } else {
    let latestStart = -1;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!;
      const type = recordValue(record.payload)?.type;
      if (["task_started", "turn_started", "user_message"].includes(String(type))
        || (latestStart < 0 && classifyTurnRecord(record, true).starts)) {
        latestStart = index;
      }
    }
    const lifecycle = turnStateFromRecords(records, "codex");
    if (lifecycle.state === "terminal") {
      turnBoundaryFound = true;
      currentRecords = [];
      turnStartedAt = null;
    } else if (latestStart >= 0) {
      turnBoundaryFound = true;
      currentRecords = records.slice(latestStart);
      const startedAt = Date.parse(String(records[latestStart]?.timestamp ?? ""));
      turnStartedAt = Number.isFinite(startedAt) ? startedAt : null;
    }
  }
  if (!turnBoundaryFound) {
    // A retained call can bound the process it launched even after clipping.
    const opening = currentRecords.find(record => {
      const type = recordValue(record.payload)?.type;
      return type === "function_call" || type === "custom_tool_call"
        || recordsValue(recordValue(record.message)?.content).some(part => part.type === "tool_use");
    });
    turnStartedAt = turnRecordTimestamp(opening?.timestamp);
  }
  let recentWait: AgentActivityFacts["recentWait"] = null;
  const complete = (id: unknown, at: number) => {
    if (typeof id !== "string") return;
    const entry = calls.get(id);
    if (entry && !waitShapedCall(entry.call)) recentWait = null;
    if (entry && waitShapedCall(entry.call)) {
      const command = entry.call.input.command ?? entry.call.input.cmd;
      recentWait = { finishedAt: at, command: typeof command === "string" ? checkCommand(command) : null };
    }
    calls.delete(id);
  };
  let lastAgentWorkAt: number | null = null;
  let undatedWork = false;
  for (const record of currentRecords) {
    const at = Date.parse(String(record.timestamp ?? ""));
    const work = engine === "copilot"
      ? record.type === "assistant.message" || record.type === "tool.execution_start" || record.type === "tool.execution_complete"
      : isAgentWorkRecord(record, codex);
    if (work) {
      if (typeof record.timestamp !== "string" || !Number.isFinite(at)) undatedWork = true;
      else if (at <= nowMs) {
        lastAgentWorkAt = Math.max(lastAgentWorkAt ?? at, at);
        undatedWork = false;
      }
    }
    const payload = recordValue(record.payload);
    if (payload?.type === "function_call" || payload?.type === "custom_tool_call") {
      let input: Record<string, unknown> = {};
      try { input = recordValue(JSON.parse(String(payload.arguments ?? payload.input ?? "{}"))) ?? {}; } catch { input = { code: String(payload.arguments ?? payload.input ?? "") }; }
      if (typeof payload.call_id === "string" && typeof payload.name === "string") calls.set(payload.call_id, { call: { name: payload.name, input, startedAt: at }, at });
    } else if (payload?.type === "function_call_output" || payload?.type === "custom_tool_call_output") complete(payload.call_id, at);
    for (const part of recordsValue(recordValue(record.message)?.content)) {
      if (part.type === "tool_use" && typeof part.id === "string" && typeof part.name === "string") calls.set(part.id, { call: { name: part.name, input: recordValue(part.input) ?? {}, startedAt: at }, at });
      if (part.type === "tool_result") {
        const taskId = recordValue(record.toolUseResult)?.backgroundTaskId;
        const call = typeof part.tool_use_id === "string" ? calls.get(part.tool_use_id)?.call : null;
        const label = call?.input.description ?? call?.input.command;
        if (typeof taskId === "string" && typeof label === "string") taskLabels.set(taskId, label.slice(0, 80));
        complete(part.tool_use_id, at);
      }
    }
  }
  const openCall = [...calls.values()].sort((a,b) => b.at - a.at).find(p => waitShapedCall(p.call))?.call ?? [...calls.values()].at(-1)?.call ?? null;
  const background = pendingBackgroundTasks(foldBackgroundTaskRecords(emptyBackgroundTaskLedger(), currentRecords), nowMs).filter(t => t.kind !== "wakeup").map(task => ({ id: task.id, description: taskLabels.get(task.id) ?? null }));
  return { lastRecordAt, lastAgentWorkAt, undatedWork, ...(stopContradicted ? { stopContradicted } : {}), turnStartedAt, turnBoundaryFound, openCall, recentWait, background };
}
