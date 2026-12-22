import type { MessageKey, TFunction } from "@/lib/i18n";
import { describeMcpCall } from "@/lib/mcp/presentation";

import type { Block } from "./blocks";
import type { AgentAct, BackgroundAct } from "./call";
import type { CallItem, NoticeItem } from "./types";

/* Every word the feed writes about a call, a block or an event, in the
   reader's language. No engine name and no id is among them. */

const AGENT: Record<AgentAct, MessageKey> = {
  start: "conversation.call.agentStart", message: "conversation.call.agentMessage", wait: "conversation.call.agentWait",
  update: "conversation.call.agentUpdate", stop: "conversation.call.agentStop",
};
const BACKGROUND: Record<BackgroundAct, MessageKey> = {
  output: "conversation.call.output", input: "conversation.call.input", watch: "conversation.call.watch", stop: "conversation.call.stop",
  wake: "conversation.call.wake", schedule: "conversation.call.schedule", pause: "conversation.call.pause",
};

const ID_KEY = /(?:Id|Ids|_id|_ids|Path)$/;
/** A Delegatus title names what was done, never by id: a link carries that. */
function withoutIds(value: Record<string, unknown> | null): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !ID_KEY.test(key) && key !== "task" && key !== "pipeline" && key !== "flow")
    .map(([key, entry]) => [key, key === "target" && entry && typeof entry === "object" ? { kind: (entry as Record<string, unknown>).kind } : entry]));
}

const words = (name: string): string => name.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().trim();
const more = (title: string, detail: string): string => detail ? `${title}: ${detail}` : title;

function viewerTitle(viewer: NonNullable<CallItem["viewer"]>, server: string, t: TFunction): string {
  const args = withoutIds(viewer.args);
  /* `task` is an id in some calls and the words themselves in this one. */
  if (viewer.tool === "create_pipeline" && typeof viewer.args.task === "string") args.task = viewer.args.task;
  const title = describeMcpCall(viewer.tool, args, withoutIds(viewer.result), t).title;
  return title === t("mcp.call.runningTool", { tool: viewer.tool }) ? t("conversation.call.mcp", { server, tool: words(viewer.tool) }) : title.replace(/\s+/g, " ").trim();
}

export function callTitle(item: Pick<CallItem, "facts" | "viewer">, t: TFunction): string {
  const { facts } = item;
  switch (facts.kind) {
    case "read": {
      const file = facts.file || t("conversation.call.someFile");
      const title = facts.lines ? t("conversation.call.readLines", { file, from: facts.lines[0], to: facts.lines[1] }) : t("conversation.call.read", { file });
      return facts.more ? `${title} ${t("conversation.call.moreFiles", { count: facts.more })}` : title;
    }
    case "list": return more(t("conversation.call.list"), facts.where);
    case "search": return facts.where ? t("conversation.call.searchIn", { what: facts.what, where: facts.where }) : t("conversation.call.search", { what: facts.what });
    case "edit": {
      const [first] = facts.files;
      if (!first) return t("conversation.call.editSome");
      const title = facts.files.length > 1 ? t("conversation.call.editMany", { file: first.file, count: facts.files.length - 1 }) : t("conversation.call.edit", { file: first.file });
      const counted = facts.files.filter((file) => file.added !== undefined);
      if (!counted.length) return title;
      const sum = (key: "added" | "removed") => counted.reduce((total, file) => total + (file[key] ?? 0), 0);
      return `${title} (+${sum("added")} −${sum("removed")})`;
    }
    case "command": return facts.note || (facts.command ? t("conversation.call.command", { command: facts.command }) : t("conversation.call.commandSome"));
    case "web": return facts.query ? t("conversation.call.webSearch", { what: facts.query }) : more(t("conversation.call.webPage"), facts.address);
    case "mcp": return item.viewer ? viewerTitle(item.viewer, facts.server, t) : t("conversation.call.mcp", { server: facts.server, tool: words(facts.tool) });
    case "agent": return more(t(AGENT[facts.act]), facts.task || facts.name);
    case "plan": return t("conversation.call.plan");
    case "picture": return more(t(facts.act === "view" ? "conversation.call.pictureView" : "conversation.call.pictureMake"), facts.what);
    case "background": return more(t(BACKGROUND[facts.act]), facts.what);
    case "question": return more(t("conversation.call.question"), facts.what);
    case "skill": return more(t("conversation.call.skill"), facts.name);
    case "script": {
      if (facts.edits) return callTitle({ facts: facts.edits, viewer: null }, t);
      if (facts.shell && facts.does) return t("conversation.call.command", { command: facts.does });
      const title = more(t("conversation.call.script"), facts.does);
      return facts.more ? `${title} ${t("conversation.call.moreSteps", { count: facts.more })}` : title;
    }
    case "other": return t("conversation.call.other", { tool: facts.tool });
  }
}

type Work = "read" | "command" | "change" | "search" | "task" | "web" | "agent" | "plan" | "picture" | "question" | "tool";
const WORK: Record<CallItem["facts"]["kind"], Work> = {
  read: "read", list: "read", search: "search", edit: "change", command: "command", script: "command", background: "command", web: "web",
  agent: "agent", plan: "plan", picture: "picture", question: "question", mcp: "tool", skill: "tool", other: "tool",
};
const ORDER = Object.values({ ...WORK, task: "task" as const }).filter((work, at, all) => all.indexOf(work) === at);

function workOf({ facts, viewer }: CallItem): Work {
  if (facts.kind === "script" && facts.edits) return "change";
  return viewer && /(?:^|_)tasks?(?:_|$)/.test(viewer.tool) ? "task" : WORK[facts.kind];
}

/** A folded block's work by kind, the most of it first: "3 reads, 2 changes, 1 task". */
export function blockWork(block: Pick<Block, "calls">, t: TFunction): string {
  const counts = new Map<Work, number>();
  for (const call of block.calls) counts.set(workOf(call), (counts.get(workOf(call)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || ORDER.indexOf(a[0]) - ORDER.indexOf(b[0]))
    .map(([work, count]) => t(`conversation.block.${work}`, { count })).join(", ");
}

/** The one line of a folded block on a phone. A block of one call keeps that call's title. */
export function blockTitle(block: Pick<Block, "calls" | "failed">, t: TFunction): string {
  if (block.calls.length === 1) return callTitle(block.calls[0]!, t);
  const steps = t("conversation.block.steps", { count: block.calls.length });
  return block.failed ? `${steps}, ${t("conversation.block.errors", { count: block.failed })}` : steps;
}

const NOTICES: Record<Exclude<NoticeItem["event"], "system" | "note" | "turn-failed">, MessageKey> = {
  interrupted: "conversation.notice.interrupted", retry: "conversation.notice.retry", compacted: "conversation.notice.compacted",
  "review-started": "conversation.notice.reviewStarted", "review-ended": "conversation.notice.reviewEnded", earlier: "conversation.notice.earlier",
};

export function noticeTitle(item: Pick<NoticeItem, "event" | "failure" | "label" | "text" | "count">, t: TFunction): string {
  if (item.event === "turn-failed") return t(item.failure?.reason === "auth" ? "conversation.notice.signIn" : "conversation.notice.turnFailed");
  if (item.event === "note") return item.text;
  if (item.event === "system") return t("conversation.notice.system");
  return t(NOTICES[item.event], { count: item.count });
}

export const unknownTitle = (item: { recordType: string; count: number }, t: TFunction): string => {
  const title = item.recordType ? t("conversation.notice.unknown", { type: item.recordType }) : t("conversation.notice.unknownLine");
  return item.count > 1 ? `${title} ×${item.count}` : title;
};
