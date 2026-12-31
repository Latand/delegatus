import { emptyBackgroundTaskLedger, foldBackgroundTaskRecords, pendingBackgroundTasks } from "@/lib/pipelines/backgroundTasks";
import { recordValue, recordsValue } from "@/lib/scanner/json";
import { lastTurnFromRecords } from "@/lib/scanner/turnDuration";
import { turnStateFromRecords } from "@/lib/accounts/migration/turnState";
import { checkCommand, waitShapedCall, type AgentActivityFacts } from "./agentActivity";

const bookkeeping = new Set(["update_plan", "TodoWrite", "TaskOutput", "wait_for_check", "sleep", "wait", "Monitor"]);

/** A wrapper may poll one call and start another, including via a saved
 * promise. Inspect each invocation separately, skipping quoted examples. */
function substantiveWrapper(code: string): boolean {
  const calls = code.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|\btools\.(\w+)\s*\(/g);
  let invoked = false;
  for (const match of calls) {
    if (!match[1]) continue;
    invoked = true;
    const name = match[1].split("__").at(-1)!;
    if (bookkeeping.has(name)) continue;
    if (name !== "write_stdin" && name !== "recorded_check" && name !== "exec_command") return true;
    const start = match.index! + match[0].length;
    const end = code.indexOf(")", start);
    const args = code.slice(start, end < 0 ? undefined : end);
    if (name === "write_stdin" && !/\bchars["']?\s*:\s*["'][^"']/.test(args)) continue;
    if (name === "recorded_check" && /\baction["']?\s*:\s*["']read["']/.test(args)) continue;
    if (name === "exec_command" && waitShapedCall({ name, input: { cmd: args } })) continue;
    return true;
  }
  // The wrapper can itself do work without dispatching another tool.
  return !invoked;
}

function substantiveCall(call: NonNullable<AgentActivityFacts["openCall"]>): boolean {
  const name = call.name.split(/__|\./).at(-1)!;
  if (name === "exec" && typeof call.input.code === "string") return substantiveWrapper(call.input.code);
  if (waitShapedCall(call) || bookkeeping.has(name)) return false;
  return name !== "recorded_check" || call.input.action !== "read";
}

/** Native tool identities keep concurrent calls and their results separate. */
export function activityFactsFromRecords(records: Record<string, unknown>[], nowMs = Date.now()): AgentActivityFacts {
  const calls = new Map<string, { call: NonNullable<AgentActivityFacts["openCall"]>; at: number }>();
  const taskLabels = new Map<string, string>();
  const recordTimes = records.map(record => Date.parse(String(record.timestamp ?? ""))).filter(Number.isFinite);
  const lastRecordAt = recordTimes.reduce<number | null>((latest, at) => Math.max(latest ?? 0, at), null);
  const codex = records.some(record => record.type === "response_item" || record.type === "event_msg");
  const opening = records.find(record => {
    const payload = recordValue(record.payload);
    return payload?.type === "task_started" || payload?.type === "function_call" || payload?.type === "custom_tool_call"
      || recordsValue(recordValue(record.message)?.content).some(part => part.type === "tool_use");
  });
  const openingAt = Date.parse(String(opening?.timestamp ?? ""));
  // A retained call predates the process it launched, even when the prompt
  // that opened the turn has scrolled out of the bounded tail.
  const lastTurn = lastTurnFromRecords(records, codex);
  let turnStartedAt = lastTurn?.endedAt === null
    ? lastTurn.startedAt
    : !lastTurn && Number.isFinite(openingAt) ? openingAt : null;
  const initialTurnStartedAt = turnStartedAt;
  let currentRecords = lastTurn?.endedAt !== null
    ? lastTurn ? [] : records
    : initialTurnStartedAt === null ? records : records.filter(record => Date.parse(String(record.timestamp ?? "")) >= initialTurnStartedAt);
  let turnBoundaryFound = !!lastTurn && lastTurn.endedAt === null;
  if (codex) {
    let latestStart = -1;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!;
      const type = recordValue(record.payload)?.type;
      if (["task_started", "turn_started", "user_message"].includes(String(type))) {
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
  let lastToolCallAt: number | undefined;
  const start = (id: string, call: NonNullable<AgentActivityFacts["openCall"]>, at: number, authored: boolean) => {
    calls.set(id, { call, at });
    if (authored && Number.isFinite(at) && substantiveCall(call)) {
      lastToolCallAt = Math.max(lastToolCallAt ?? at, at);
    }
  };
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
  for (const record of currentRecords) {
    const at = Date.parse(String(record.timestamp ?? ""));
    const payload = recordValue(record.payload);
    if (payload?.type === "function_call" || payload?.type === "custom_tool_call") {
      let input: Record<string, unknown> = {};
      try { input = recordValue(JSON.parse(String(payload.arguments ?? payload.input ?? "{}"))) ?? {}; } catch { input = { code: String(payload.arguments ?? payload.input ?? "") }; }
      if (typeof payload.call_id === "string" && typeof payload.name === "string") start(payload.call_id, { name: payload.name, input, startedAt: at }, at, record.type === "response_item");
    } else if (payload?.type === "function_call_output" || payload?.type === "custom_tool_call_output") complete(payload.call_id, at);
    for (const part of recordsValue(recordValue(record.message)?.content)) {
      if (part.type === "tool_use" && typeof part.id === "string" && typeof part.name === "string") start(part.id, { name: part.name, input: recordValue(part.input) ?? {}, startedAt: at }, at,
        record.type === "assistant" && !record.isApiErrorMessage && recordValue(record.message)?.model !== "<synthetic>");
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
  return { lastRecordAt, turnStartedAt, turnBoundaryFound, lastToolCallAt, openCall, recentWait, background };
}
