import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { translate, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { laneFace } from "./cardFace";
import { summarizePipeline } from "./pipelineSummary";
import { TaskAgents, type LooseTalk, type TaskAgentsProps } from "./TaskAgents";

/* The agents' part of an opened card, whatever the task holds: one pipeline,
   several, none with loose conversations, or nothing at all. */

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, MouseEvent: dom.MouseEvent });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
});

const NOW = Date.parse("2026-12-21T12:00:00Z");
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const t: TFunction = ((key: string, params?: Record<string, unknown>) => translate("en", key as never, params as never)) as TFunction;
const lane = (id: string, state: Pipeline["state"]) => laneFace({ t, locale: "en", nowMs: NOW }, summarizePipeline({
  id, task: `Pipeline ${id}`, taskIds: ["t1"], project: "project-a", state, stateDetail: null, createdAt: iso(300), closedAt: state === "closed" ? iso(10) : null, srcConversationId: null,
  cursor: { stageId: "build", state: "running" }, stages: [{ id: "build", kind: "run", next: null, onFail: null, prompt: "", effectiveRole: { roleId: "builder", engine: "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: null } }],
  runs: [{ stageId: "build", attempts: [{ n: 1, state: state === "running" ? "running" : "passed", startedAt: iso(40), completedAt: state === "running" ? null : iso(20), conversationId: `conversation_${id}` }] }],
} as unknown as Pipeline));
const talk = (key: string, extra: Partial<LooseTalk> = {}): LooseTalk => ({ key, title: `Talk ${key}`, engine: "claude", state: "Idle", working: false, asks: false, startedMs: NOW - 3_600_000, endedMs: NOW - 600_000, file: { path: `/fixture/${key}.jsonl` } as FileEntry, ...extra });

function mount(props: Partial<TaskAgentsProps>) {
  const opened: string[] = [];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(<TaskAgents lanes={[]} open={0} talks={[]} conversations={0} lead={null}
    onOpenStage={(pipeline, stage) => opened.push(`${pipeline.id}/${stage.id}`)} onOpenTalk={(file) => opened.push(file.path)} onOpenAll={() => opened.push("all")} {...props} />));
  return { host, opened };
}
const click = (element: Element | null) => { expect(element).toBeTruthy(); flushSync(() => (element as HTMLElement).click()); };
const chains = (host: HTMLElement) => [...host.querySelectorAll("[data-full-chain]")].map((chain) => chain.getAttribute("data-full-chain"));

test("one pipeline is its stages with no title over them, and a stage opens its conversation", () => {
  const { host, opened } = mount({ lanes: [lane("a", "running")], open: 1, conversations: 1 });
  expect(chains(host)).toEqual(["a"]);
  expect(host.querySelector(".bc-lane-title")).toBeNull();
  click(host.querySelector('button[data-stage="build"]'));
  click(host.querySelector("[data-open-talks]"));
  expect(opened).toEqual(["a/build", "all"]);
});

test("several pipelines are named, the open ones shown and the finished ones behind one line", () => {
  const { host } = mount({ lanes: [lane("a", "running"), lane("b", "running"), lane("c", "closed")], open: 2 });
  expect(chains(host)).toEqual(["a", "b"]);
  expect([...host.querySelectorAll(".bc-lane-title")].map((title) => title.textContent)).toEqual(["Pipeline a", "Pipeline b"]);
  click(host.querySelector("[data-earlier-lanes]"));
  expect(chains(host)).toEqual(["a", "b", "c"]);
});

test("a task of conversations alone lists each with its state while it works or asks, else its age, and opens it", () => {
  const { host, opened } = mount({ talks: [talk("one"), talk("two", { working: true, endedMs: null, state: "Working" }), talk("three", { asks: true, state: "Question" })], conversations: 3 });
  expect(chains(host)).toEqual([]);
  expect([...host.querySelectorAll("[data-member] time")].slice(1).map((time) => time.textContent)).toEqual(["Working", "Question"]);
  click(host.querySelector('[data-member="/fixture/one.jsonl"]'));
  expect(opened).toEqual(["/fixture/one.jsonl"]);
});

test("a task with no agent at all draws nothing", () => {
  expect(mount({}).host.childElementCount).toBe(0);
});
