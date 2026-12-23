import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { setLocale } from "@/lib/i18n";
import { publishConversationAvailability } from "@/lib/mcp/availability";
import { fmtWakeClock } from "@/components/wakeupFormat";

import { claudePhoneRowLines, codexPhoneRowLines, ENV_PREFIXED_COMMAND, FAILING_STDERR, SUBSTITUTION_COMMAND, WRAPPED_COMMAND } from "../__fixtures__/codexPhoneRows";
import { createFeedSession } from "../parse";
import { Timeline } from "./Timeline";

/*
 * What the reader sees of an agent's calls (operator, 2026-12-22): the last
 * block of actions is open while it is the last thing in the feed; anything
 * new after it, or the end of the turn, folds it into one line; a press opens
 * it and it stays open. The same transcripts are read from both engines.
 */

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent,
});

let root: Root | null = null;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  document.body.replaceChildren();
  publishConversationAvailability(new Set());
  setLocale("en");
});

type Engine = "claude" | "codex";
const at = (second: number) => new Date(Date.UTC(2026, 11, 22, 9, 0, second)).toISOString();
const json = (value: unknown) => JSON.stringify(value);

/** The same steps as each engine writes them. */
const WRITE = {
  claude: {
    say: (second: number, text: string) => [json({ type: "assistant", uuid: `say-${second}`, timestamp: at(second), message: { role: "assistant", content: [{ type: "text", text }] } })],
    think: (second: number, thinking: string) => [json({ type: "assistant", uuid: `think-${second}`, timestamp: at(second), message: { role: "assistant", content: [{ type: "thinking", thinking, signature: "s" }] } })],
    ask: (second: number, text: string) => [json({ type: "user", uuid: `ask-${second}`, timestamp: at(second), message: { role: "user", content: text } })],
    run: (second: number, id: string, command: string) => [json({ type: "assistant", uuid: `run-${id}`, timestamp: at(second), message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } })],
    end: (second: number, id: string, output: string, failed = false) => [json({ type: "user", uuid: `end-${id}`, timestamp: at(second), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: failed, content: output }] } })],
    mcp: (second: number, id: string, tool: string, args: object, result: object) => [
      json({ type: "assistant", uuid: `mcp-${id}`, timestamp: at(second), message: { role: "assistant", content: [{ type: "tool_use", id, name: `mcp__viewer__${tool}`, input: args }] } }),
      json({ type: "user", uuid: `mcp-end-${id}`, timestamp: at(second + 1), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: json(result) }] } }),
    ],
  },
  codex: {
    say: (second: number, text: string) => [json({ type: "response_item", timestamp: at(second), payload: { type: "message", id: `say-${second}`, role: "assistant", content: [{ type: "output_text", text }] } })],
    think: (second: number, text: string) => [json({ type: "response_item", timestamp: at(second), payload: { type: "reasoning", id: `think-${second}`, summary: [{ type: "summary_text", text }] } })],
    ask: (second: number, text: string) => [json({ type: "response_item", timestamp: at(second), payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } })],
    run: (second: number, id: string, command: string) => [json({ type: "response_item", timestamp: at(second), payload: { type: "function_call", call_id: id, name: "exec_command", arguments: json({ cmd: command }) } })],
    end: (second: number, id: string, output: string, failed = false) => [json({ type: "response_item", timestamp: at(second), payload: { type: "function_call_output", call_id: id, output: `Process exited with code ${failed ? 1 : 0}\nOutput:\n${output}` } })],
    mcp: (second: number, id: string, tool: string, args: object, result: object) => [
      json({ type: "response_item", timestamp: at(second), payload: { type: "function_call", call_id: id, name: tool, namespace: "mcp__viewer__", arguments: json(args) } }),
      json({ type: "response_item", timestamp: at(second + 1), payload: { type: "function_call_output", call_id: id, output: json(result) } }),
    ],
  },
} as const;

/** One feed that is given more of its transcript, the way a tail reads it. */
let conversations = 0;
function feed(engine: Engine, memoryKey: string | null = `conversation_fold_${conversations += 1}`) {
  const session = createFeedSession({ engine, fmt: engine, cwd: "/workspace/demo", showSvc: false, lineFilter: "" });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  let lines: string[] = [];
  return {
    host,
    draw(more: readonly string[], running: boolean) {
      lines = [...lines, ...more];
      const { items } = session.feed(lines, 0);
      flushSync(() => root!.render(<Timeline entries={items} running={running} engine={engine} memoryKey={memoryKey} />));
      return host;
    },
  };
}
const press = (element: Element | null) => flushSync(() => (element as HTMLElement).click());
const calls = (host: Element) => [...host.querySelectorAll("[data-tool-row] [data-call-title]")].map((title) => title.textContent);
const folded = (host: Element) => [...host.querySelectorAll('[data-block="folded"]')].map((block) => block.textContent);
const call = (host: Element, id: string) => host.querySelector<HTMLElement>(`[data-call="${id}"]`);

for (const engine of ["claude", "codex"] as const) {
  const { say, think, ask, run, end, mcp } = WRITE[engine];
  const twoCalls = [...run(1, "c1", "git status"), ...end(2, "c1", "clean"), ...run(3, "c2", "bun test"), ...end(4, "c2", "3 pass")];

  describe(engine, () => {
    test("the last block is seen in full, one line per call, until something new comes after it", () => {
      const { host, draw } = feed(engine);
      draw([...say(0, "Looking."), ...twoCalls], true);
      expect(calls(host)).toEqual(["Command git status", "Command bun test"]);
      expect(folded(host)).toEqual([]);
      draw(run(5, "c3", "git diff"), true);
      expect(calls(host)).toHaveLength(3);
      draw([...end(6, "c3", "+1"), ...say(7, "All green.")], true);
      expect(calls(host)).toEqual([]);
      expect(folded(host)).toHaveLength(1);
      expect(folded(host)[0]).toContain("3 commands");
    });

    for (const [what, after] of [["a thought", think(9, "Now the second part.")], ["an answer", say(9, "Done.")], ["a message", ask(9, "And the docs?")]] as const) {
      test(`${what} folds the block above it`, () => {
        const { host, draw } = feed(engine);
        draw([...say(0, "Looking."), ...twoCalls], true);
        expect(folded(host)).toHaveLength(0);
        draw(after, true);
        expect(folded(host)).toHaveLength(1);
      });
    }

    test("the end of the turn folds the last block", () => {
      const { host, draw } = feed(engine);
      draw([...say(0, "Looking."), ...twoCalls], true);
      draw([], false);
      expect(calls(host)).toEqual([]);
      expect(folded(host)).toHaveLength(1);
    });

    test("a press opens a folded block, and it stays open while the turn goes on", () => {
      const { host, draw } = feed(engine);
      draw([...say(0, "Looking."), ...twoCalls, ...say(5, "Next.")], true);
      press(host.querySelector("[data-block-line]"));
      expect(calls(host)).toEqual(["Command git status", "Command bun test"]);
      /* Opened, they stand under the line that opened them. */
      expect([...host.querySelectorAll("[data-tool-row]")].map((row) => row.hasAttribute("data-nested"))).toEqual([true, true]);
      draw([...run(6, "c4", "git push"), ...end(7, "c4", "ok"), ...say(8, "Pushed.")], false);
      expect(calls(host).slice(0, 2)).toEqual(["Command git status", "Command bun test"]);
      press(host.querySelector('[data-block-line][aria-expanded="true"]'));
      expect(calls(host)).toEqual(["Command git push"]);
    });

    test("a call opened while its block runs keeps the block open when it folds", () => {
      const { host, draw } = feed(engine);
      draw([...say(0, "Looking."), ...twoCalls], true);
      const row = call(host, "c1")!;
      press(row.querySelector("button"));
      expect(row.querySelector("[data-detail-output]")!.textContent).toContain("clean");
      draw(say(5, "All green."), true);
      /* The same rows, not new ones in their place. */
      expect(call(host, "c1")).toBe(row);
      expect(row.querySelector("[data-detail-output]")).not.toBeNull();
      expect(calls(host)).toHaveLength(2);
    });

    test("a failed call keeps its cause in view when its block folds, and opens to its output", () => {
      const { host, draw } = feed(engine);
      draw([...say(0, "Looking."), ...run(1, "c1", "git status"), ...end(2, "c1", "clean"), ...run(3, "c2", "bun test"), ...end(4, "c2", "1 fail\nerror: the total is wrong", true), ...say(5, "I see.")], true);
      /* The line names the work; how many failed stands in its title, and the failed row under it. */
      expect(folded(host)[0]).toContain("2 commands");
      expect(host.querySelector("[data-block-line]")!.getAttribute("title")).toBe("2 steps, 1 error: 2 commands");
      expect(calls(host)).toEqual(["Command bun test: error: the total is wrong"]);
      press(call(host, "c2")!.querySelector(".tl-failed"));
      expect(call(host, "c2")!.querySelector("[data-detail-output]")!.textContent).toContain("1 fail");
      expect(call(host, "c2")!.querySelector("[data-detail-input]")!.textContent).toContain("bun test");
    });

    test("a call that never answered says so apart from its title, so a long title cannot cut it", () => {
      const { host, draw } = feed(engine);
      const command = `bun test ${"src/receipts ".repeat(12)}`.trim();
      draw([...say(0, "Looking."), ...run(1, "c1", command)], false);
      const row = call(host, "c1")!;
      expect(row.querySelector("[data-call-outcome]")!.textContent).toBe("· result unknown");
      expect(row.querySelector("[data-call-title]")!.textContent).not.toContain("result unknown");
      expect(row.querySelector("button")!.title).toEndWith(" · result unknown");
    });

    test("an opened failure says its exit code", () => {
      const { host, draw } = feed(engine);
      const failed = engine === "claude" ? "Exit code 1\n1 fail" : "1 fail";
      draw([...say(0, "Looking."), ...run(1, "c1", "bun test"), ...end(2, "c1", failed, true)], true);
      press(call(host, "c1")!.querySelector(".tl-failed"));
      const detail = call(host, "c1")!;
      expect(detail.textContent).toContain("exit code 1");
      expect(detail.querySelector("[data-detail-output]")!.textContent).not.toContain("Exit code");
    });

    test("a thought is plain text with nothing to press, before and after the work goes on", () => {
      const long = `${"The totals differ by one line, so the rounding is at fault. ".repeat(60)}So I round once.`;
      const { host, draw } = feed(engine);
      draw([...think(0, long), ...twoCalls, ...say(5, "Done.")], false);
      const thought = host.querySelector("[data-thought]")!;
      expect(thought.textContent).toBe(long);
      expect(thought.querySelectorAll("button, details, [aria-expanded]")).toHaveLength(0);
    });

    test("a started agent and a message to one stay their own visible links through every fold", () => {
      const { host, draw } = feed(engine);
      draw([
        ...say(0, "I start a reviewer."), ...run(1, "c1", "git status"), ...end(2, "c1", "clean"),
        ...mcp(3, "spawn", "spawn_agent", { role: "reviewer", prompt: "Review it", title: "Review the receipts" }, { conversationId: "conversation_reviewer" }),
        ...mcp(5, "send", "send_message", { conversationId: "conversation_reviewer", text: "Look at the totals first" }, { conversationId: "conversation_reviewer", status: "delivered" }),
        ...run(7, "c2", "git log"), ...end(8, "c2", "one"), ...say(9, "Waiting."),
      ], false);
      const rows = () => [...host.querySelectorAll("[data-agent-row]")];
      expect(rows()).toHaveLength(2);
      /* The conversation is not listed yet: the row says the agent is starting. */
      expect(rows()[0]!.querySelector("a")).toBeNull();
      expect(rows()[0]!.querySelector("[data-agent-pending]")).not.toBeNull();
      flushSync(() => publishConversationAvailability(new Set(["conversation_reviewer"])));
      expect(rows().map((row) => row.querySelector("[data-agent-link]")?.getAttribute("href"))).toEqual(["#c=conversation_reviewer", "#c=conversation_reviewer"]);
      /* The calls on either side stay calls of their own. */
      expect(calls(host)).toHaveLength(4);
    });

    test("a Delegatus call is titled in the reader's language and opens to what it names", () => {
      const { host, draw } = feed(engine);
      const lines = [...say(0, "I file it."), ...mcp(1, "task", "create_task", { text: "Fix the totals" }, { id: "task_9", taskId: "task_9", text: "Fix the totals" }), ...say(3, "Filed.")];
      draw(lines, false);
      const english = calls(host)[0]!;
      flushSync(() => setLocale("uk"));
      expect(calls(host)[0]).not.toBe(english);
      expect(calls(host)[0]).toContain("Fix the totals");
      expect(calls(host)[0]).not.toContain("create_task");
      press(call(host, "task")!.querySelector("button"));
      const navigated: unknown[] = [];
      const listen = (event: Event) => navigated.push((event as CustomEvent).detail);
      window.addEventListener("llv:mcp-navigate", listen);
      press(call(host, "task")!.querySelector('[data-entity-link="task"]'));
      window.removeEventListener("llv:mcp-navigate", listen);
      expect(navigated).toEqual([{ kind: "task", id: "task_9" }]);
    });

    test("a long output opens at its first lines, a failed one at its last, and whole on a press", () => {
      const numbers = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n");
      const { host, draw } = feed(engine);
      draw([...run(1, "good", "seq 60"), ...end(2, "good", numbers), ...say(3, "ok"), ...run(4, "bad", "seq 60 | false"), ...end(5, "bad", `${numbers}\nerror: broken pipe`, true), ...say(6, "no")], false);
      const text = (id: string) => call(host, id)!.querySelector("[data-detail-output] [data-detail-text]")!.textContent!;
      press(call(host, "good")!.querySelector("button"));
      press(call(host, "bad")!.querySelector(".tl-failed"));
      expect(text("good")).toStartWith("line 1\n");
      expect(text("good")).not.toContain("line 60");
      expect(text("bad")).toEndWith("error: broken pipe");
      press(call(host, "good")!.querySelector(".tl-detail-more"));
      expect(text("good")).toEndWith("line 60");
    });

    test("a call shows its time and context once it ended, and neither while it runs", () => {
      const { host, draw } = feed(engine);
      draw(run(1, "c1", "bun run build"), true);
      expect(call(host, "c1")!.dataset.callState).toBe("running");
      expect(call(host, "c1")!.querySelector("[data-context-tokens]")).toBeNull();
      draw(end(6, "c1", "built"), true);
      expect(call(host, "c1")!.dataset.callState).toBe("done");
      expect(call(host, "c1")!.textContent).toMatch(/5\s?s/);
      expect(call(host, "c1")!.querySelector("[data-context-tokens]")).not.toBeNull();
    });
  });
}

test("the same work reads the same from both engines, line for line", () => {
  const read = (engine: Engine) => {
    const { host, draw } = feed(engine, null);
    draw(engine === "codex" ? codexPhoneRowLines() : claudePhoneRowLines(), true);
    const rows = [...host.querySelectorAll("[data-row-key]")].map((row) => `${(row as HTMLElement).dataset.feedKind}: ${[...row.querySelectorAll("[data-call-title], [data-block-line] > .tl-cut, [data-tts-body]")].map((part) => part.textContent).join(" / ")}`);
    flushSync(() => root!.unmount());
    root = null;
    document.body.replaceChildren();
    return rows;
  };
  const codex = read("codex");
  expect(codex.length).toBeGreaterThan(18);
  expect(codex).toEqual(read("claude"));
});

test("a scheduled wake-up says on its line when it fires, in the reader's language", () => {
  const { host, draw } = feed("claude");
  draw([
    json({ type: "assistant", uuid: "wake", timestamp: at(1), message: { role: "assistant", content: [{ type: "tool_use", id: "wake", name: "ScheduleWakeup", input: { delaySeconds: 1200, reason: "check CI", prompt: "go on" } }] } }),
    ...WRITE.claude.end(2, "wake", "Next wakeup scheduled for 09:20:01 (in 1200s)."),
  ], true);
  const time = fmtWakeClock(Date.parse(at(1)) + 1_200_000, "en");
  expect(call(host, "wake")!.querySelector("[data-call-outcome]")!.textContent).toBe(`· at ${time}`);
  flushSync(() => setLocale("uk"));
  expect(call(host, "wake")!.querySelector("[data-call-outcome]")!.textContent).toBe(`· о ${time}`);
});

test("a command is titled by what it runs, and opens to the command as it ran", () => {
  const { host, draw } = feed("codex", null);
  draw(codexPhoneRowLines(), true);
  const titles = calls(host).join("\n");
  expect(titles).toContain("bun run scripts/collect-rows.ts --width 390");
  for (const wrapper of ["sandboxctl proxy", "DEMO_CONFIG_HOME", "DEMO_TMP", "-d)"]) expect(titles).not.toContain(wrapper);
  /* Nothing a command said is on its closed row, but the cause of a failure. */
  expect(titles).toContain("error: expected the row box to contain its own label");
  expect(host.textContent).not.toContain("bun test v1.3.3");
  expect(host.textContent).not.toContain(FAILING_STDERR);
  for (const button of host.querySelectorAll('[data-tool-row] .tl-line[aria-expanded="false"]')) press(button);
  const commands = [...host.querySelectorAll("[data-detail-input] [data-detail-text]")].map((text) => text.textContent!.replace(/\s+/g, " "));
  for (const command of [WRAPPED_COMMAND, ENV_PREFIXED_COMMAND, SUBSTITUTION_COMMAND]) expect(commands).toContain(command.replace(/\s+/g, " "));
});
