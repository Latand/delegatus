import { parseScheduleWakeup } from "@/lib/wakeup";

import type { FileDiff } from "../diff";
import type { ToolOutputBlock } from "../parse";
import { boundedToolArguments } from "../toolRedaction";
import { claudeInput } from "./claude";
import { codexInput } from "./codex";
import { callEvent } from "./project";
import type { CallItem } from "./types";

/* What a call opens to. Read when it is opened: the item itself holds neither
   the input nor the output, so a long feed pays nothing for either. */

export type CallInput =
  | { kind: "command"; text: string; cwd: string }
  | { kind: "changes"; files: readonly FileDiff[]; more: boolean }
  | { kind: "fields"; fields: readonly { name: string; value: string }[] };

export type CallDetail = {
  /** Null when neither the record nor the live turn kept the arguments. */
  input: CallInput | null;
  output: {
    text: string;
    /** Only the end of a long output is kept. */
    truncated: boolean;
    stderr: string;
    exitCode: number | null;
    /** Text and pictures in order, when the result carried a picture. */
    blocks: readonly ToolOutputBlock[];
  } | null;
};

const fieldValue = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";

export function argumentFields(args: Record<string, unknown>): CallInput {
  return {
    kind: "fields",
    fields: Object.entries(boundedToolArguments(args)).filter(([, value]) => value !== null && value !== undefined && value !== "")
      .map(([name, value]) => ({ name, value: fieldValue(value) })),
  };
}

function recordedInput(item: CallItem, line: string | undefined): CallInput | null {
  if (!line) return null;
  try {
    const record = JSON.parse(line) as Record<string, unknown>;
    const args = record.payload ? codexInput(record) : claudeInput(record, item.id);
    /* A command still running is known only from its record. It reads the same as a finished one. */
    const command = args?.cmd ?? args?.command;
    if (callEvent(item)?.family === "shell" && typeof command === "string" && command) return { kind: "command", text: command, cwd: callEvent(item)?.cwd ?? "" };
    return args ? argumentFields(args) : null;
  } catch {
    return null;
  }
}

/** When a scheduled wake-up fires, once its result says so. */
export const wakeAt = (item: CallItem): number | null =>
  item.facts.kind === "background" && item.facts.act === "wake" && item.state === "done"
    ? parseScheduleWakeup(null, item.at, callEvent(item)?.outputPreview).fireAt : null;

/** `line` is the transcript line `item.line` names, when the window has it. */
export function callDetail(item: CallItem, line?: string): CallDetail {
  const event = callEvent(item);
  const input: CallInput | null = event?.command ? { kind: "command", text: event.command, cwd: event.cwd ?? "" }
    : event?.body ? { kind: "changes", files: event.body.files, more: event.body.filesTruncated }
    : recordedInput(item, line) ?? (item.viewer ? argumentFields(item.viewer.args) : null);
  const settled = item.state !== "running" && event;
  return {
    input,
    output: settled ? {
      text: event.outputPreview, truncated: event.outputTruncated, stderr: event.stderr ?? "",
      exitCode: event.exitCode ?? null, blocks: event.outputBlocks ?? [],
    } : null,
  };
}
